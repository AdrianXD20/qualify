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
  estadoConnect,
  resumenCuidador,
  resumenAdmin,
  actualizarEstadoAdmin,
  liquidarCuidadorAdmin,
  sincronizarAdmin,
} = require('../controllers/pagosController');
const { autenticar } = require('../middleware/auth');

router.get('/config', obtenerConfig);
router.post('/metodos/setup-intent', autenticar, crearSetupIntent);
router.get('/metodos', autenticar, listarMetodos);
router.delete('/metodos/:pmId', autenticar, eliminarMetodo);
router.post('/crear-intent', autenticar, crearPaymentIntent);
router.post('/confirmar', autenticar, confirmarPago);
router.post('/connect/onboarding', autenticar, crearOnboardingConnect);

/**
 * @swagger
 * /api/pagos/connect/estado:
 *   get:
 *     summary: Consultar si el cuidador ya terminó su onboarding de Stripe Connect
 *     tags: [Pagos]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Estado de la cuenta Connect, requisitos pendientes y si puede recibir transferencias
 *       404:
 *         description: Perfil de cuidador no encontrado
 */
router.get('/connect/estado', autenticar, estadoConnect);

/**
 * @swagger
 * /api/pagos/cuidador/resumen:
 *   get:
 *     summary: Obtener dinero acumulado y próximo pago semanal (martes) del cuidador autenticado
 *     tags: [Pagos]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Resumen de dinero acumulado por cobrar, total liquidado y fecha del próximo martes
 *       404:
 *         description: Perfil de cuidador no encontrado
 */
router.get('/cuidador/resumen', autenticar, resumenCuidador);

/**
 * @swagger
 * /api/pagos/admin/resumen:
 *   get:
 *     summary: Resumen global de pagos, comisiones (5%) y dinero acumulado por cuidador (solo admin)
 *     tags: [Pagos]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Totales, acumulado_cuidadores, proximo_pago_fecha y lista de pagos
 *       403:
 *         description: Solo administradores
 */
router.get('/admin/resumen', autenticar, resumenAdmin);

router.put('/admin/:servicio_id/estado', autenticar, actualizarEstadoAdmin);

/**
 * @swagger
 * /api/pagos/admin/liquidar-cuidador/{cuidador_id}:
 *   post:
 *     summary: Liquidar todos los servicios pagados de un cuidador (corte semanal de martes, solo admin)
 *     tags: [Pagos]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: cuidador_id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Servicios marcados como liquidados y monto liquidado
 *       403:
 *         description: Solo administradores
 */
router.post('/admin/liquidar-cuidador/:cuidador_id', autenticar, liquidarCuidadorAdmin);

/**
 * @swagger
 * /api/pagos/admin/sincronizar:
 *   post:
 *     summary: Ejecutar ahora la conciliación y liquidación automática (solo admin)
 *     description: >
 *       Consulta Stripe para actualizar pagos pendientes/en proceso, registra el
 *       historial y liquida los servicios finalizados cuyo cuidador tiene una
 *       cuenta de Stripe Connect activa. También corre automáticamente cada pocos
 *       minutos en segundo plano.
 *     tags: [Pagos]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Resultado del ciclo de automatización
 *       403:
 *         description: Solo administradores
 */
router.post('/admin/sincronizar', autenticar, sincronizarAdmin);

module.exports = router;
