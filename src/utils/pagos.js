const Stripe = require('stripe');

const COMISION_PORCENTAJE = 5;
const MONEDA = 'mxn';

function obtenerStripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  return new Stripe(key);
}

function calcularDesglose(total) {
  const montoTotal = Math.round(Number(total) * 100) / 100;
  const comisionPlataforma = Math.round(montoTotal * (COMISION_PORCENTAJE / 100) * 100) / 100;
  const montoCuidador = Math.round((montoTotal - comisionPlataforma) * 100) / 100;
  return { montoTotal, comisionPlataforma, montoCuidador };
}

function estadoPagoDesdeStripe(status) {
  if (status === 'succeeded') return 'pagado';
  if (status === 'canceled') return 'cancelado';
  return 'en_proceso';
}

function cuentaConnectLista(account) {
  const transfers = account?.capabilities?.transfers;
  return Boolean(
    account?.details_submitted &&
      account?.payouts_enabled &&
      (transfers === 'active' || transfers === true)
  );
}

module.exports = {
  COMISION_PORCENTAJE,
  MONEDA,
  obtenerStripe,
  calcularDesglose,
  estadoPagoDesdeStripe,
  cuentaConnectLista,
};
