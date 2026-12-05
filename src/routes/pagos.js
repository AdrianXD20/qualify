const express = require('express');
const router = express.Router();
const {
  obtenerConfig,
  crearSetupIntent,
  listarMetodos,
  eliminarMetodo,
  crearPaymentIntent,
  confirmarPago,
  crearOnboardingConnect,
  resumenAdmin,
  actualizarEstadoAdmin,
} = require('../controllers/pagosController');
const { autenticar } = require('../middleware/auth');

router.get('/config', obtenerConfig);
router.post('/metodos/setup-intent', autenticar, crearSetupIntent);
router.get('/metodos', autenticar, listarMetodos);
router.delete('/metodos/:pmId', autenticar, eliminarMetodo);
router.post('/crear-intent', autenticar, crearPaymentIntent);
router.post('/confirmar', autenticar, confirmarPago);
router.post('/connect/onboarding', autenticar, crearOnboardingConnect);
router.get('/admin/resumen', autenticar, resumenAdmin);
router.put('/admin/:servicio_id/estado', autenticar, actualizarEstadoAdmin);

module.exports = router;
