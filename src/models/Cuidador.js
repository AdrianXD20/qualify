const Joi = require('joi');

const esquemaCuidador = Joi.object({
  usuario_id: Joi.number().integer().positive().required(),
  cedula: Joi.string()
    .pattern(/^\d{7,8}$/)
    .optional()
    .allow(null, '')
    .messages({ 'string.pattern.base': 'La cédula profesional debe tener entre 7 y 8 dígitos numéricos' }),
  titulo: Joi.string().max(150).optional().allow(''),
  rfc: Joi.string()
    .uppercase()
    .pattern(/^[A-Z0-9]{12,13}$/)
    .optional()
    .allow(null, '')
    .messages({ 'string.pattern.base': 'El RFC debe tener entre 12 y 13 caracteres alfanuméricos' }),
  verificado: Joi.boolean().optional(),
  descripcion: Joi.string().max(1000).optional().allow(''),
  anios_experiencia: Joi.number().integer().min(0).max(80).optional(),
  tarifa_hora: Joi.number().precision(2).positive().optional(),
  especialidades: Joi.string().max(500).optional().allow(''),
});

module.exports = { esquemaCuidador };
