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
  resumenCuidador,
  resumenAdmin,
  actualizarEstadoAdmin,
  liquidarCuidadorAdmin,
} = require('../controllers/pagosController');
const { autenticar } = require('../middleware/auth');

router.get('/config', obtenerConfig);
router.post('/metodos/setup-intent', autenticar, crearSetupIntent);
router.get('/metodos', autenticar, listarMetodos);
router.delete('/metodos/:pmId', autenticar, eliminarMetodo);
router.post('/crear-intent', autenticar, crearPaymentIntent);
router.post('/confirmar', autenticar, confirmarPago);
router.post('/connect/onboarding', autenticar, crearOnboardingConnect);
router.get('/cuidador/resumen', autenticar, resumenCuidador);
router.get('/admin/resumen', autenticar, resumenAdmin);
router.put('/admin/:servicio_id/estado', autenticar, actualizarEstadoAdmin);
router.post('/admin/liquidar-cuidador/:cuidador_id', autenticar, liquidarCuidadorAdmin);

module.exports = router;
