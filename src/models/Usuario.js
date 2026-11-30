const Joi = require('joi');

const esquemaUsuario = Joi.object({
  rol: Joi.string().valid('familiar', 'cuidador').required(),
  nombre: Joi.string().min(2).max(100).required(),
  correo: Joi.string().email().max(254).required(),
  telefono: Joi.string().max(20).optional().allow(''),
  password: Joi.string().min(8).max(72).required(),
});

const esquemaLogin = Joi.object({
  correo: Joi.string().email().max(254).required(),
  password: Joi.string().max(72).required(),
});

module.exports = { esquemaUsuario, esquemaLogin };
