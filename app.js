const express = require("express")
const exphbs = require("express-handlebars")

const path = require("path")
const crypto = require("crypto")
const { promisify } = require("util")
const scrypt = promisify(crypto.scrypt)
const { DataTypes } = require("sequelize")

const Sequelize = require("./config/bd")

const Consumo = require("./models/Consumo")
const Eletrodomestico = require("./models/eletrodomestico")
const Usuario = require("./models/usuario")

const app = express()
const port = 3000
const sessoes = new Map()
const DURACAO_SESSAO = 7 * 24 * 60 * 60 * 1000
const COOKIE_SESSAO = "aqua_sid"


// ==========================================
// EXPRESS
// ==========================================

app.use(express.urlencoded({ extended: true }))
app.use(express.json())
app.use(express.static(path.join(__dirname, "public")))


// ==========================================
// HANDLEBARS
// ==========================================

app.engine("handlebars", exphbs.engine({

    defaultLayout: "main",

    helpers: {

        eq: function (a, b) {
            return a === b
        },

        formatDate: function (data) {

            if (!data) {
                return ""
            }

            const partes = data.split("-")

            return `${partes[2]}/${partes[1]}/${partes[0]}`
        }

    }

}))

app.set("view engine", "handlebars")
app.set("views", path.join(__dirname, "views"))

function lerCookie(req, nome) {
    const item = (req.headers.cookie || "").split(";").map(parte => parte.trim()).find(parte => parte.startsWith(`${nome}=`))
    if (!item) return null
    try { return decodeURIComponent(item.slice(nome.length + 1)) } catch { return null }
}

function gravarCookie(res, req, valor) {
    const secure = req.secure || process.env.NODE_ENV === "production" ? "; Secure" : ""
    res.setHeader("Set-Cookie", `${COOKIE_SESSAO}=${encodeURIComponent(valor)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DURACAO_SESSAO / 1000}${secure}`)
}

function limparCookie(res, req) {
    const secure = req.secure || process.env.NODE_ENV === "production" ? "; Secure" : ""
    res.setHeader("Set-Cookie", `${COOKIE_SESSAO}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`)
}

function criarSessao(req, res, sessao) {
    if (req.sessaoId) sessoes.delete(req.sessaoId)
    const id = crypto.randomBytes(32).toString("base64url")
    sessoes.set(id, { ...sessao, expiraEm: Date.now() + DURACAO_SESSAO })
    gravarCookie(res, req, id)
}

app.use((req, res, next) => {
    const id = lerCookie(req, COOKIE_SESSAO)
    const sessao = id && sessoes.get(id)
    if (sessao && sessao.expiraEm > Date.now()) {
        req.sessao = sessao
        req.sessaoId = id
        res.locals.usuarioLogado = sessao.tipo === "usuario" ? sessao.nome : null
        res.locals.visitante = sessao.tipo === "visitante"
    } else {
        if (id) sessoes.delete(id)
        res.locals.usuarioLogado = null
        res.locals.visitante = false
        if (id) limparCookie(res, req)
    }

    const rotasPublicas = ["/acesso", "/entrar", "/visitante", "/sair"]
    if (!req.sessao && !rotasPublicas.includes(req.path)) return res.redirect("/acesso")
    next()
})

async function gerarHashSenha(senha) {
    const salt = crypto.randomBytes(16).toString("hex")
    const derivada = await scrypt(senha, salt, 64)
    return `${salt}:${derivada.toString("hex")}`
}

async function verificarSenha(senha, registro) {
    if (!registro || !registro.includes(":")) return false
    const [salt, hashHex] = registro.split(":")
    const esperado = Buffer.from(hashHex, "hex")
    const obtido = await scrypt(senha, salt, esperado.length)
    return esperado.length === obtido.length && crypto.timingSafeEqual(esperado, obtido)
}

function emailValido(email) {
    return typeof email === "string" && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

function mostrarAcesso(res, erro = null, status = 400) {
    return res.status(erro ? status : 200).render("acesso", {
        layout: "main",
        noNav: true,
        title: "Acesso",
        erro
    })
}


// ==========================================
// VALIDAÇÕES
// ==========================================

const TIPOS_CONSUMO = ["Água", "Energia"]

const MENSAGENS_VALIDAS = ["cadastrado", "editado", "excluido"]

const CATEGORIAS = [
    "Cozinha",
    "Lavanderia",
    "Climatização",
    "Entretenimento",
    "Informática",
    "Limpeza",
    "Água",
    "Banheiro",
    "Cuidados pessoais"
]

function numeroValido(valor) {

    return valor !== undefined
        && valor !== ""
        && Number.isFinite(Number(valor))
        && Number(valor) >= 0

}

function consumoValido({ tipo, data, valor }) {

    return TIPOS_CONSUMO.includes(tipo)
        && /^\d{4}-\d{2}-\d{2}$/.test(data || "")
        && numeroValido(valor)

}

function equipamentoValido(corpo) {

    const nome = typeof corpo.nome === "string" ? corpo.nome.trim() : ""

    return nome.length >= 2
        && nome.length <= 100
        && CATEGORIAS.includes(corpo.categoria)
        && numeroValido(corpo.consumoEnergia)
        && numeroValido(corpo.consumoAgua)

}



// ==========================================
// AUTENTICAÇÃO E CONTA
// ==========================================

app.get("/acesso", (req, res) => {
    if (req.sessao?.tipo === "usuario") return res.redirect("/")
    mostrarAcesso(res, req.query.erro === "credenciais" ? "Email ou senha incorretos." : null)
})

app.post("/entrar", async (req, res) => {
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : ""
    const senha = typeof req.body.senha === "string" ? req.body.senha : ""
    try {
        if (!emailValido(email) || senha.length > 200) {
            return mostrarAcesso(res, "Informe um email válido e uma senha.")
        }
        let usuario = await Usuario.findOne({ where: { email } })
        if (usuario) {
            if (!(await verificarSenha(senha, usuario.passwordHash))) {
                return mostrarAcesso(res, "Email ou senha incorretos.")
            }
        } else {
            if (senha.length < 10) return mostrarAcesso(res, "No primeiro acesso, use uma senha com pelo menos 10 caracteres.")
            const nomeEmail = email.split("@")[0].replace(/[._+-]+/g, " ").trim().slice(0, 80)
            usuario = await Usuario.create({
                nome: nomeEmail.length >= 2 ? nomeEmail : "Usuário",
                email,
                passwordHash: await gerarHashSenha(senha)
            })
        }
        criarSessao(req, res, { tipo: "usuario", usuarioId: usuario.id, nome: usuario.nome, email: usuario.email })
        res.redirect("/")
    } catch (erro) {
        console.log("Erro ao autenticar conta:", erro)
        mostrarAcesso(res, "Não foi possível entrar agora. Tente novamente.", 500)
    }
})

app.post("/visitante", (req, res) => {
    criarSessao(req, res, { tipo: "visitante", nome: "Visitante" })
    res.redirect("/")
})

app.post("/sair", (req, res) => {
    if (req.sessaoId) sessoes.delete(req.sessaoId)
    limparCookie(res, req)
    res.redirect("/acesso")
})

app.get("/conta", async (req, res) => {
    if (req.sessao.tipo === "visitante") {
        return res.render("conta", { title: "Conta", pagina: "conta", visitante: true })
    }
    const usuario = await Usuario.findByPk(req.sessao.usuarioId)
    if (!usuario) {
        sessoes.delete(req.sessaoId)
        limparCookie(res, req)
        return res.redirect("/acesso")
    }
    res.render("conta", { title: "Minha conta", pagina: "conta", conta: usuario.get({ plain: true }), atualizada: req.query.atualizada === "1" })
})

app.post("/conta/editar", async (req, res) => {
    if (req.sessao.tipo !== "usuario") return res.redirect("/acesso")
    const usuario = await Usuario.findByPk(req.sessao.usuarioId)
    if (!usuario) return res.redirect("/acesso")
    const nome = typeof req.body.nome === "string" ? req.body.nome.trim() : ""
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : ""
    const senhaAtual = typeof req.body.senhaAtual === "string" ? req.body.senhaAtual : ""
    const novaSenha = typeof req.body.novaSenha === "string" ? req.body.novaSenha : ""
    const confirmarSenha = typeof req.body.confirmarSenha === "string" ? req.body.confirmarSenha : ""
    if (nome.length < 2 || nome.length > 80 || !emailValido(email) || !(await verificarSenha(senhaAtual, usuario.passwordHash))) {
        return res.status(400).render("conta", { title: "Minha conta", pagina: "conta", conta: usuario.get({ plain: true }), erro: "Confira o nome, email e senha atual." })
    }
    if (email !== usuario.email && await Usuario.findOne({ where: { email } })) {
        return res.status(400).render("conta", { title: "Minha conta", pagina: "conta", conta: usuario.get({ plain: true }), erro: "Esse email já está sendo usado." })
    }
    if ((novaSenha || confirmarSenha) && (novaSenha.length < 10 || novaSenha.length > 200 || novaSenha !== confirmarSenha)) {
        return res.status(400).render("conta", { title: "Minha conta", pagina: "conta", conta: usuario.get({ plain: true }), erro: "A nova senha deve ter 10 caracteres ou mais e coincidir com a confirmação." })
    }
    usuario.nome = nome
    usuario.email = email
    if (novaSenha) usuario.passwordHash = await gerarHashSenha(novaSenha)
    await usuario.save()
    const sessaoAtualizada = sessoes.get(req.sessaoId)
    if (sessaoAtualizada) Object.assign(sessaoAtualizada, { nome, email })
    res.redirect("/conta?atualizada=1")
})

app.post("/conta/excluir", async (req, res) => {
    if (req.sessao.tipo !== "usuario") return res.redirect("/acesso")
    const usuario = await Usuario.findByPk(req.sessao.usuarioId)
    const senha = typeof req.body.senha === "string" ? req.body.senha : ""
    if (!usuario || !(await verificarSenha(senha, usuario.passwordHash))) {
        return res.status(400).render("conta", { title: "Minha conta", pagina: "conta", conta: usuario?.get({ plain: true }), erro: "A senha não confere. A conta continua ativa." })
    }
    await usuario.destroy()
    for (const [idSessao, sessao] of sessoes.entries()) {
        if (sessao.tipo === "usuario" && sessao.usuarioId === usuario.id) sessoes.delete(idSessao)
    }
    limparCookie(res, req)
    res.redirect("/acesso")
})

// HOME
// ==========================================

app.get("/", (req, res) => {

    res.render("home", {
        title: "Início",
        pagina: "inicio"
    })

})


// ==========================================
// Página de consumo
// ==========================================

app.get("/consumos", async (req, res) => {

    try {
        const consumos = await Consumo.findAll({
            raw: true,
            order: [["data", "DESC"]]
        })

        let totalAgua = 0
        let totalEnergia = 0
        consumos.forEach(consumo => {
            if (consumo.tipo === "Água") totalAgua += Number(consumo.valor)
            if (consumo.tipo === "Energia") totalEnergia += Number(consumo.valor)
        })

        res.render("consumos", {
            title: "Consumo",
            pagina: "consumos",
            consumos,
            totalAgua,
            totalEnergia,
            mensagem: MENSAGENS_VALIDAS.includes(req.query.mensagem) ? req.query.mensagem : null
        })
    } catch (erro) {
        console.log("Erro ao buscar consumos:", erro)
        res.status(500).send("Erro ao carregar a página de consumo")
    }

})

app.get("/sobre", (req, res) => {
    res.render("sobre", {
        title: "Sobre",
        pagina: "sobre"
    })
})


// ==========================================
// FORMULÁRIO DE CADASTRO DE CONSUMO
// ==========================================

app.get("/consumos/cadastrar", (req, res) => {

    res.render("consumo/cadastrar", {
        title: "Novo consumo",
        pagina: "consumos"
    })

})


// ==========================================
// CADASTRAR CONSUMO
// ==========================================

app.post("/consumos/add", async (req, res) => {

    try {

        const { tipo, data, valor } = req.body

        if (!consumoValido({ tipo, data, valor })) {

            return res.status(400).send("Dados inválidos")

        }

        await Consumo.create({

            tipo: tipo,

            data: data,

            valor: valor

        })

        res.redirect("/consumos?mensagem=cadastrado")

    } catch (erro) {

        console.log("Erro ao cadastrar consumo:", erro)

        res.status(500).send("Erro ao cadastrar consumo")

    }

})


// ==========================================
// FORMULÁRIO DE EDIÇÃO DE CONSUMO
// ==========================================

app.get("/consumos/editar/:id", async (req, res) => {

    try {

        const id = req.params.id

        const consumo = await Consumo.findByPk(id, {
            raw: true
        })

        if (!consumo) {

            return res.status(404).send("Consumo não encontrado")

        }

        res.render("consumo/editar", {
            title: "Editar consumo",
            pagina: "consumos",
            consumo: consumo
        })

    } catch (erro) {

        console.log("Erro ao buscar consumo:", erro)

        res.status(500).send("Erro ao buscar consumo")

    }

})


// ==========================================
// EDITAR CONSUMO
// ==========================================

app.post("/consumos/editar/:id", async (req, res) => {

    try {

        const id = req.params.id

        const { tipo, data, valor } = req.body

        if (!consumoValido({ tipo, data, valor })) {

            return res.status(400).send("Dados inválidos")

        }

        const consumo = await Consumo.findByPk(id)

        if (!consumo) {

            return res.status(404).send("Consumo não encontrado")

        }

        consumo.tipo = tipo

        consumo.data = data

        consumo.valor = valor

        await consumo.save()

        res.redirect("/consumos?mensagem=editado")

    } catch (erro) {

        console.log("Erro ao editar consumo:", erro)

        res.status(500).send("Erro ao editar consumo")

    }

})


// ==========================================
// EXCLUIR CONSUMO
// ==========================================

app.post("/consumos/excluir/:id", async (req, res) => {

    try {

        const id = req.params.id

        const consumo = await Consumo.findByPk(id)

        if (!consumo) {

            return res.status(404).send("Consumo não encontrado")

        }

        await consumo.destroy()

        res.redirect("/consumos?mensagem=excluido")

    } catch (erro) {

        console.log("Erro ao excluir consumo:", erro)

        res.status(500).send("Erro ao excluir consumo")

    }

})


// ==========================================
// ELETRODOMÉSTICOS
// ==========================================

const equipamentosIniciais = [

    {
        nome: "Geladeira",
        categoria: "Cozinha",
        consumoEnergia: 55,
        consumoAgua: 0
    },

    {
        nome: "Freezer",
        categoria: "Cozinha",
        consumoEnergia: 60,
        consumoAgua: 0
    },

    {
        nome: "Micro-ondas",
        categoria: "Cozinha",
        consumoEnergia: 12,
        consumoAgua: 0
    },

    {
        nome: "Air Fryer",
        categoria: "Cozinha",
        consumoEnergia: 10,
        consumoAgua: 0
    },

    {
        nome: "Máquina de lavar",
        categoria: "Lavanderia",
        consumoEnergia: 14,
        consumoAgua: 1200
    },

    {
        nome: "Notebook",
        categoria: "Informática",
        consumoEnergia: 20,
        consumoAgua: 0
    },

    {
        nome: "TV Smart",
        categoria: "Entretenimento",
        consumoEnergia: 30,
        consumoAgua: 0
    },

    {
        nome: "Ventilador",
        categoria: "Climatização",
        consumoEnergia: 8,
        consumoAgua: 0
    },

    {
        nome: "Purificador de água",
        categoria: "Água",
        consumoEnergia: 10,
        consumoAgua: 30
    },

    {
        nome: "Chuveiro elétrico",
        categoria: "Banheiro",
        consumoEnergia: 250,
        consumoAgua: 3000
    }

]


// ==========================================
// LISTAR ELETRODOMÉSTICOS
// ==========================================

app.get("/eletrodomesticos", async (req, res) => {

    try {

        const equipamentos = await Eletrodomestico.findAll({

            where: {
                visivel: true
            },

            order: [
                ["categoria", "ASC"],
                ["nome", "ASC"]
            ]

        })

        res.render("eletrodomesticos", {

            title: "Equipamentos",

            pagina: "equipamentos",

            equipamentos: equipamentos.map(e => e.get({ plain: true })),

            equipamentoEditar: null

        })

    } catch (erro) {

        console.log(erro)

        res.status(500).send("Erro ao listar equipamentos.")

    }

})


// ==========================================
// CADASTRAR ELETRODOMÉSTICO
// ==========================================

app.post("/eletrodomesticos", async (req, res) => {

    try {

        if (!equipamentoValido(req.body)) {

            return res.status(400).send("Dados inválidos")

        }

        await Eletrodomestico.create({

            nome: req.body.nome.trim(),

            categoria: req.body.categoria,

            consumoEnergia: req.body.consumoEnergia,

            consumoAgua: req.body.consumoAgua,

            visivel: true

        })

        res.redirect("/eletrodomesticos")

    } catch (erro) {

        console.log(erro)

        res.status(500).send("Erro ao cadastrar equipamento.")

    }

})


// ==========================================
// ABRIR EDIÇÃO
// ==========================================

app.get("/eletrodomesticos/editar/:id", async (req, res) => {

    try {

        const equipamentos = await Eletrodomestico.findAll({

            where: {
                visivel: true
            },

            order: [
                ["categoria", "ASC"],
                ["nome", "ASC"]
            ]

        })

        const equipamentoEditar = await Eletrodomestico.findByPk(
            req.params.id
        )

        if (!equipamentoEditar) {

            return res.status(404).send("Equipamento não encontrado.")

        }

        res.render("eletrodomesticos", {

            title: "Editar equipamento",

            pagina: "equipamentos",

            equipamentos: equipamentos.map(e => e.get({ plain: true })),

            equipamentoEditar: equipamentoEditar.get({ plain: true })

        })

    } catch (erro) {

        console.log(erro)

        res.status(500).send("Erro ao abrir edição.")

    }

})


// ==========================================
// ATUALIZAR ELETRODOMÉSTICO
// ==========================================

app.post("/eletrodomesticos/editar/:id", async (req, res) => {

    try {

        if (!equipamentoValido(req.body)) {

            return res.status(400).send("Dados inválidos")

        }

        await Eletrodomestico.update({

            nome: req.body.nome.trim(),

            categoria: req.body.categoria,

            consumoEnergia: req.body.consumoEnergia,

            consumoAgua: req.body.consumoAgua

        }, {

            where: {
                id: req.params.id
            }

        })

        res.redirect("/eletrodomesticos")

    } catch (erro) {

        console.log(erro)

        res.status(500).send("Erro ao editar equipamento.")

    }

})


// ==========================================
// EXCLUIR ELETRODOMÉSTICO
// ==========================================

app.post("/eletrodomesticos/excluir/:id", async (req, res) => {

    try {
        const equipamento = await Eletrodomestico.findByPk(req.params.id)
        if (!equipamento) return res.status(404).send("Equipamento não encontrado.")

        await equipamento.destroy()
        res.redirect(req.body.origem === "ocultos" ? "/equipamentos-ocultos" : "/eletrodomesticos")
    } catch (erro) {
        console.log("Erro ao excluir equipamento:", erro)
        res.status(500).send("Erro ao excluir equipamento.")
    }

})


// ==========================================
// OCULTAR ELETRODOMÉSTICO
// ==========================================

app.post("/ocultar/:id", async (req, res) => {

    try {

        await Eletrodomestico.update({

            visivel: false

        }, {

            where: {
                id: req.params.id
            }

        })

        res.redirect("/eletrodomesticos")

    } catch (erro) {

        console.log(erro)

        res.status(500).send("Erro ao ocultar equipamento.")

    }

})


// ==========================================
// EQUIPAMENTOS OCULTOS
// ==========================================

app.get("/equipamentos-ocultos", async (req, res) => {

    try {

        const equipamentos = await Eletrodomestico.findAll({

            where: {
                visivel: false
            },

            order: [
                ["categoria", "ASC"],
                ["nome", "ASC"]
            ]

        })

        res.render("ocultos", {

            title: "Equipamentos ocultos",

            pagina: "equipamentos",

            equipamentos: equipamentos.map(e => e.get({ plain: true }))

        })

    } catch (erro) {

        console.log(erro)

        res.status(500).send("Erro ao listar ocultos.")

    }

})


// ==========================================
// RESTAURAR ELETRODOMÉSTICO
// ==========================================

app.post("/restaurar/:id", async (req, res) => {

    try {

        await Eletrodomestico.update({

            visivel: true

        }, {

            where: {
                id: req.params.id
            }

        })

        res.redirect("/equipamentos-ocultos")

    } catch (erro) {

        console.log(erro)

        res.status(500).send("Erro ao restaurar equipamento.")

    }

})


// ==========================================
// /equipamentos (antiga página por usuário)
// ==========================================

app.get("/equipamentos", (req, res) => {

    res.redirect("/eletrodomesticos")

})


// ==========================================
// INICIAR BANCO E SERVIDOR
// ==========================================

async function iniciar() {

    try {

        await Sequelize.sync()

        // Adiciona suporte a senha se o banco já tinha a tabela de usuários antiga.
        const interfaceBanco = Sequelize.getQueryInterface()
        const tabelaUsuarios = Usuario.getTableName()
        const colunasUsuario = await interfaceBanco.describeTable(tabelaUsuarios)
        if (!colunasUsuario.passwordHash) {
            await interfaceBanco.addColumn(tabelaUsuarios, "passwordHash", {
                type: DataTypes.STRING(255),
                allowNull: true
            })
        }

        const indicesUsuario = await interfaceBanco.showIndex(tabelaUsuarios)
        const emailJaUnico = indicesUsuario.some(indice => indice.unique && indice.fields.some(campo => campo.attribute === "email" || campo.name === "email"))
        if (!emailJaUnico) {
            try {
                await interfaceBanco.addIndex(tabelaUsuarios, ["email"], {
                    unique: true,
                    name: "usuarios_email_unique"
                })
            } catch (erroIndice) {
                console.log("Índice único de email não criado; confirme se há emails duplicados no banco.")
            }
        }

        const quantidade = await Eletrodomestico.count()

        if (quantidade === 0) {

            await Eletrodomestico.bulkCreate(equipamentosIniciais)

            console.log("Equipamentos iniciais cadastrados.")

        }

    } catch (erro) {

        console.log("Erro ao preparar o banco de dados:")

        throw erro

    }

}

iniciar().then(() => {

    app.listen(port, () => {

        console.log(`Servidor rodando em http://localhost:${port}`)

    })

}).catch((erro) => {

    console.log("Erro ao iniciar aplicação:")

    console.log(erro)

})
