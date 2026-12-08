const { DataTypes } = require("sequelize");
const sequelize = require("../config/bd");


const Usuario = sequelize.define("Usuario", {

    nome:{
        type:DataTypes.STRING,
        allowNull:false
    },

    email:{
        type:DataTypes.STRING,
        allowNull:false,
        unique:true
    },

    passwordHash:{
        type:DataTypes.STRING(255),
        allowNull:true
    }

});


module.exports = Usuario;
