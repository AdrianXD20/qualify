const Stripe = require('stripe');
const { db } = require('../config/supabase');
const { esAdmin, igual } = require('../utils/acceso');

const COMISION_PORCENTAJE = 5;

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

function emitirEstadoPago(req, payload) {
  const io = req.app?.get('io');
  if (io) {
    io.emit('pago_actualizado', payload);
  }
}

async function asegurarClienteStripe(stripe, usuarioId) {
  const { data: usuario, error } = await db
    .from('usuarios')
    .select('id, nombre, correo, stripe_customer_id')
    .eq('id', usuarioId)
    .single();

  if (error || !usuario) {
    throw new Error('Usuario no encontrado');
  }

  if (usuario.stripe_customer_id) {
    return usuario.stripe_customer_id;
  }

  const customer = await stripe.customers.create({
    email: usuario.correo,
    name: usuario.nombre,
    metadata: { usuario_id: String(usuario.id) },
  });

  await db
    .from('usuarios')
    .update({ stripe_customer_id: customer.id })
    .eq('id', usuario.id);

  return customer.id;
}

// GET /api/pagos/config
async function obtenerConfig(req, res) {
  res.json({
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null,
    comisionPorcentaje: COMISION_PORCENTAJE,
    stripeConfigurado: Boolean(process.env.STRIPE_SECRET_KEY),
    moneda: 'mxn',
  });
}

// POST /api/pagos/metodos/setup-intent
async function crearSetupIntent(req, res) {
  try {
    const stripe = obtenerStripe();
    if (!stripe) {
      return res.status(503).json({ error: 'STRIPE_SECRET_KEY no configurada en el servidor' });
    }

    const customerId = await asegurarClienteStripe(stripe, req.usuario.id);
    const setupIntent = await stripe.setupIntents.create({
      customer: customerId,
      automatic_payment_methods: { enabled: true },
    });

    res.json({
      client_secret: setupIntent.client_secret,
      customer_id: customerId,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// GET /api/pagos/metodos
async function listarMetodos(req, res) {
  try {
    const stripe = obtenerStripe();
    if (!stripe) {
      return res.status(503).json({ error: 'STRIPE_SECRET_KEY no configurada en el servidor' });
    }

    const customerId = await asegurarClienteStripe(stripe, req.usuario.id);
    const metodos = await stripe.paymentMethods.list({
      customer: customerId,
      type: 'card',
    });

    res.json(
      (metodos.data || []).map((pm) => ({
        id: pm.id,
        marca: pm.card?.brand || 'card',
        ultimos_4: pm.card?.last4 || '****',
        exp_mes: pm.card?.exp_month,
        exp_anio: pm.card?.exp_year,
      }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// DELETE /api/pagos/metodos/:pmId
async function eliminarMetodo(req, res) {
  try {
    const stripe = obtenerStripe();
    if (!stripe) {
      return res.status(503).json({ error: 'STRIPE_SECRET_KEY no configurada en el servidor' });
    }

    const customerId = await asegurarClienteStripe(stripe, req.usuario.id);
    const pm = await stripe.paymentMethods.retrieve(req.params.pmId);
    if (!pm || pm.customer !== customerId) {
      return res.status(403).json({ error: 'No tienes permiso para eliminar esta tarjeta' });
    }

    await stripe.paymentMethods.detach(req.params.pmId);
    res.json({ mensaje: 'Tarjeta eliminada' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// POST /api/pagos/crear-intent
async function crearPaymentIntent(req, res) {
  try {
    const stripe = obtenerStripe();
    if (!stripe) {
      return res.status(503).json({ error: 'STRIPE_SECRET_KEY no configurada en el servidor' });
    }

    const servicioId = Number(req.body?.servicio_id);
    const paymentMethodId = req.body?.payment_method_id ? String(req.body.payment_method_id) : undefined;

    if (!servicioId) {
      return res.status(400).json({ error: 'servicio_id es requerido' });
    }

    const { data: servicio, error: srvError } = await db
      .from('servicios')
      .select('*, abuelos(familiar_id), cuidadores(id, usuario_id, stripe_account_id, stripe_onboarded)')
      .eq('id', servicioId)
      .single();

    if (srvError || !servicio) {
      return res.status(404).json({ error: 'Servicio no encontrado' });
    }

    const familiarId = servicio.abuelos?.familiar_id;
    if (!esAdmin(req.usuario) && !igual(familiarId, req.usuario.id)) {
      return res.status(403).json({ error: 'Solo el familiar contratante puede pagar este servicio' });
    }

    if (servicio.estado_pago === 'pagado' || servicio.estado_pago === 'liquidado') {
      return res.status(409).json({ error: 'Este servicio ya fue pagado' });
    }

    const totalBase = Number(servicio.total || 0);
    if (!Number.isFinite(totalBase) || totalBase <= 0) {
      return res.status(400).json({ error: 'El servicio no tiene un monto total válido' });
    }

    const { montoTotal, comisionPlataforma, montoCuidador } = calcularDesglose(totalBase);
    const amountCentavos = Math.round(montoTotal * 100);
    const feeCentavos = Math.round(comisionPlataforma * 100);

    const customerId = await asegurarClienteStripe(stripe, req.usuario.id);

    const intentParams = {
      amount: amountCentavos,
      currency: 'mxn',
      customer: customerId,
      automatic_payment_methods: paymentMethodId ? undefined : { enabled: true },
      ...(paymentMethodId
        ? {
            payment_method: paymentMethodId,
            confirm: true,
            return_url: process.env.FRONTEND_URL || 'https://qualify-mo00.onrender.com',
          }
        : {}),
      metadata: {
        servicio_id: String(servicio.id),
        usuario_id: String(req.usuario.id),
        cuidador_id: String(servicio.cuidador_id),
        comision_plataforma: String(comisionPlataforma),
        monto_cuidador: String(montoCuidador),
      },
    };

    // Si el cuidador tiene cuenta Stripe Connect activa, transferir directo dejando 5% a la plataforma
    if (servicio.cuidadores?.stripe_account_id && servicio.cuidadores?.stripe_onboarded) {
      intentParams.transfer_data = { destination: servicio.cuidadores.stripe_account_id };
      intentParams.application_fee_amount = feeCentavos;
    }

    const paymentIntent = await stripe.paymentIntents.create(intentParams);

    const nuevoEstado =
      paymentIntent.status === 'succeeded'
        ? 'pagado'
        : paymentIntent.status === 'canceled'
          ? 'cancelado'
          : 'en_proceso';

    await db
      .from('servicios')
      .update({
        estado_pago: nuevoEstado,
        stripe_payment_intent_id: paymentIntent.id,
        monto_plataforma: comisionPlataforma,
        monto_cuidador: montoCuidador,
        ...(nuevoEstado === 'pagado' ? { pagado_en: new Date().toISOString() } : {}),
      })
      .eq('id', servicio.id);

    emitirEstadoPago(req, {
      servicio_id: servicio.id,
      estado_pago: nuevoEstado,
      total: montoTotal,
      monto_plataforma: comisionPlataforma,
      monto_cuidador: montoCuidador,
    });

    res.json({
      client_secret: paymentIntent.client_secret,
      payment_intent_id: paymentIntent.id,
      status: paymentIntent.status,
      estado_pago: nuevoEstado,
      total: montoTotal,
      comision_plataforma: comisionPlataforma,
      monto_cuidador: montoCuidador,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// POST /api/pagos/confirmar
async function confirmarPago(req, res) {
  try {
    const stripe = obtenerStripe();
    if (!stripe) {
      return res.status(503).json({ error: 'STRIPE_SECRET_KEY no configurada en el servidor' });
    }

    const servicioId = Number(req.body?.servicio_id);
    const paymentIntentId = String(req.body?.payment_intent_id || '').trim();

    if (!servicioId || !paymentIntentId) {
      return res.status(400).json({ error: 'servicio_id y payment_intent_id son requeridos' });
    }

    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
    const estadoPago =
      paymentIntent.status === 'succeeded'
        ? 'pagado'
        : paymentIntent.status === 'canceled'
          ? 'cancelado'
          : 'en_proceso';

    const { data: servicio, error } = await db
      .from('servicios')
      .update({
        estado_pago: estadoPago,
        stripe_payment_intent_id: paymentIntent.id,
        ...(estadoPago === 'pagado' ? { pagado_en: new Date().toISOString() } : {}),
      })
      .eq('id', servicioId)
      .select()
      .single();

    if (error) return res.status(400).json({ error: error.message });

    if (estadoPago === 'pagado') {
      const { montoTotal, comisionPlataforma, montoCuidador } = calcularDesglose(servicio.total || 0);
      await db.from('pagos_historial').insert([
        {
          servicio_id: servicio.id,
          usuario_id: req.usuario.id,
          cuidador_id: servicio.cuidador_id,
          stripe_payment_intent_id: paymentIntent.id,
          monto_total: montoTotal,
          comision_plataforma: comisionPlataforma,
          monto_cuidador: montoCuidador,
          estado: 'pagado',
        },
      ]);
    }

    emitirEstadoPago(req, {
      servicio_id: servicio.id,
      estado_pago: estadoPago,
    });

    res.json({
      mensaje: `Estado de pago actualizado a ${estadoPago}`,
      estado_pago: estadoPago,
      servicio,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// POST /api/pagos/webhook (raw body)
async function webhookStripe(req, res) {
  const stripe = obtenerStripe();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!stripe || !webhookSecret) {
    return res.status(503).send('Stripe webhook no configurado');
  }

  let event;
  try {
    const signature = req.headers['stripe-signature'];
    event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    const obj = event.data.object;
    const servicioId = Number(obj?.metadata?.servicio_id);

    if (servicioId) {
      let nuevoEstado = null;
      const extra = {};

      if (event.type === 'payment_intent.succeeded') {
        nuevoEstado = 'pagado';
        extra.pagado_en = new Date().toISOString();
      } else if (event.type === 'payment_intent.processing') {
        nuevoEstado = 'en_proceso';
      } else if (
        event.type === 'payment_intent.payment_failed' ||
        event.type === 'payment_intent.canceled'
      ) {
        nuevoEstado = 'cancelado';
      }

      if (nuevoEstado) {
        await db
          .from('servicios')
          .update({ estado_pago: nuevoEstado, ...extra })
          .eq('id', servicioId);

        emitirEstadoPago(req, {
          servicio_id: servicioId,
          estado_pago: nuevoEstado,
        });
      }
    }

    res.json({ received: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// POST /api/pagos/connect/onboarding (para que el cuidador conecte su cuenta bancaria)
async function crearOnboardingConnect(req, res) {
  try {
    const stripe = obtenerStripe();
    if (!stripe) {
      return res.status(503).json({ error: 'STRIPE_SECRET_KEY no configurada en el servidor' });
    }

    const { data: cuidador } = await db
      .from('cuidadores')
      .select('id, usuario_id, stripe_account_id')
      .eq('usuario_id', req.usuario.id)
      .maybeSingle();

    if (!cuidador) {
      return res.status(404).json({ error: 'Perfil de cuidador no encontrado' });
    }

    let accountId = cuidador.stripe_account_id;
    if (!accountId) {
      const account = await stripe.accounts.create({
        type: 'express',
        country: 'MX',
        capabilities: { transfers: { requested: true } },
        metadata: { cuidador_id: String(cuidador.id) },
      });
      accountId = account.id;
      await db
        .from('cuidadores')
        .update({ stripe_account_id: accountId })
        .eq('id', cuidador.id);
    }

    const baseUrl = process.env.FRONTEND_URL || 'https://qualify-mo00.onrender.com';
    const accountLink = await stripe.accountLinks.create({
      account: accountId,
      refresh_url: `${baseUrl}?connect=refresh`,
      return_url: `${baseUrl}?connect=success`,
      type: 'account_onboarding',
    });

    res.json({ url: accountLink.url, stripe_account_id: accountId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// GET /api/pagos/admin/resumen
async function resumenAdmin(req, res) {
  try {
    if (!esAdmin(req.usuario)) {
      return res.status(403).json({ error: 'Solo administradores pueden ver el resumen de pagos' });
    }

    const { data: servicios, error } = await db
      .from('servicios')
      .select('id, abuelo_id, cuidador_id, total, comision, monto_plataforma, monto_cuidador, estado, estado_pago, stripe_payment_intent_id, pagado_en, liquidado_en, creado_en, abuelos(nombre, familiar_id), cuidadores(id, usuario_id, titulo)')
      .order('creado_en', { ascending: false });

    if (error) return res.status(500).json({ error: error.message });

    const { data: usuarios } = await db.from('usuarios').select('id, nombre, correo');
    const usuariosMap = new Map((usuarios || []).map((u) => [String(u.id), u]));

    const items = (servicios || []).map((s) => {
      const { montoTotal, comisionPlataforma, montoCuidador } = calcularDesglose(s.total || 0);
      const familiar = usuariosMap.get(String(s.abuelos?.familiar_id));
      const cuidadorUsr = usuariosMap.get(String(s.cuidadores?.usuario_id));
      return {
        servicio_id: s.id,
        abuelo_nombre: s.abuelos?.nombre || 'Paciente',
        familiar_nombre: familiar?.nombre || 'Familiar',
        cuidador_nombre: cuidadorUsr?.nombre || 'Cuidador',
        cuidador_titulo: s.cuidadores?.titulo || '',
        total: montoTotal,
        monto_plataforma: Number(s.monto_plataforma ?? comisionPlataforma),
        monto_cuidador: Number(s.monto_cuidador ?? montoCuidador),
        estado_servicio: s.estado || 'pendiente',
        estado_pago: s.estado_pago || 'pendiente',
        stripe_payment_intent_id: s.stripe_payment_intent_id || null,
        pagado_en: s.pagado_en || null,
        liquidado_en: s.liquidado_en || null,
        creado_en: s.creado_en,
      };
    });

    const totales = items.reduce(
      (acc, item) => {
        if (item.estado_pago === 'pagado' || item.estado_pago === 'liquidado') {
          acc.total_cobrado += item.total;
          acc.comision_total += item.monto_plataforma;
        }
        if (item.estado_pago === 'pagado') {
          acc.por_liquidar += item.monto_cuidador;
        }
        if (item.estado_pago === 'en_proceso') {
          acc.en_proceso += 1;
        }
        return acc;
      },
      { total_cobrado: 0, comision_total: 0, por_liquidar: 0, en_proceso: 0 }
    );

    res.json({ totales, pagos: items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// PUT /api/pagos/admin/:servicio_id/estado
async function actualizarEstadoAdmin(req, res) {
  try {
    if (!esAdmin(req.usuario)) {
      return res.status(403).json({ error: 'Solo administradores pueden actualizar el estado de pago' });
    }

    const estadoPago = String(req.body?.estado_pago || '').trim();
    const permitidos = ['pendiente', 'en_proceso', 'pagado', 'liquidado', 'cancelado'];
    if (!permitidos.includes(estadoPago)) {
      return res.status(400).json({ error: `estado_pago debe ser uno de: ${permitidos.join(', ')}` });
    }

    const extra = {};
    if (estadoPago === 'pagado') extra.pagado_en = new Date().toISOString();
    if (estadoPago === 'liquidado') extra.liquidado_en = new Date().toISOString();

    const { data, error } = await db
      .from('servicios')
      .update({ estado_pago: estadoPago, ...extra })
      .eq('id', req.params.servicio_id)
      .select()
      .single();

    if (error) return res.status(400).json({ error: error.message });

    emitirEstadoPago(req, {
      servicio_id: Number(req.params.servicio_id),
      estado_pago: estadoPago,
    });

    res.json({ mensaje: `Pago marcado como ${estadoPago}`, servicio: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

module.exports = {
  obtenerConfig,
  crearSetupIntent,
  listarMetodos,
  eliminarMetodo,
  crearPaymentIntent,
  confirmarPago,
  webhookStripe,
  crearOnboardingConnect,
  resumenAdmin,
  actualizarEstadoAdmin,
};
