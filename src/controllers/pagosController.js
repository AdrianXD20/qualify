const { db } = require('../config/supabase');
const { esAdmin, igual } = require('../utils/acceso');
const pagosAutomaticos = require('../services/pagosAutomaticos');
const {
  COMISION_PORCENTAJE,
  MONEDA,
  obtenerStripe,
  calcularDesglose,
  estadoPagoDesdeStripe,
  cuentaConnectLista,
} = require('../utils/pagos');

function emitirEstadoPago(req, payload) {
  const io = req.app?.get('io');
  if (io) {
    io.emit('pago_actualizado', payload);
  }
}

async function guardarEstadoConnect(cuidadorId, accountId, account) {
  const onboarded = cuentaConnectLista(account);
  let query = db.from('cuidadores').update({ stripe_onboarded: onboarded });
  if (cuidadorId) query = query.eq('id', cuidadorId);
  else query = query.eq('stripe_account_id', accountId);

  const { error } = await query;
  if (error) {
    console.warn('[pagos] No se pudo guardar el estado de Stripe Connect:', error.message);
  }
  return onboarded;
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
    moneda: MONEDA,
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
      currency: MONEDA,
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

    const nuevoEstado = estadoPagoDesdeStripe(paymentIntent.status);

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

    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ['latest_charge'],
    });
    const estadoPago = estadoPagoDesdeStripe(paymentIntent.status);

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
      await pagosAutomaticos.registrarHistorial(servicio, paymentIntent);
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

    // Stripe avisa cuando el cuidador termina (o pierde) su onboarding Connect.
    if (event.type === 'account.updated') {
      const cuidadorId = Number(obj?.metadata?.cuidador_id) || null;
      const onboarded = await guardarEstadoConnect(cuidadorId, obj.id, obj);
      return res.json({ received: true, connect_onboarded: onboarded });
    }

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
        const { data: servicio } = await db
          .from('servicios')
          .update({ estado_pago: nuevoEstado, ...extra })
          .eq('id', servicioId)
          .select('id, abuelo_id, cuidador_id, total, stripe_payment_intent_id')
          .maybeSingle();

        if (nuevoEstado === 'pagado' && servicio) {
          try {
            const intent = await stripe.paymentIntents.retrieve(
              servicio.stripe_payment_intent_id || obj.id,
              { expand: ['latest_charge'] }
            );
            await pagosAutomaticos.registrarHistorial(servicio, intent);
          } catch (historyError) {
            console.warn('[pagos] No se pudo registrar el historial desde el webhook:', historyError.message);
          }
        }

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

// Opciones para crear una cuenta Connect v2. Se intenta primero el modo
// marketplace (la plataforma asume el riesgo, válido para cargos destino) y,
// si la plataforma está obligada a Managed Risk, se usa la configuración
// merchant + recipient que Stripe exige en ese caso.
function opcionesCuentaConnect(correo, cuidadorId, modo) {
  const base = {
    contact_email: correo,
    identity: { country: 'MX', entity_type: 'individual' },
    metadata: { cuidador_id: String(cuidadorId) },
  };

  if (modo === 'marketplace') {
    return {
      ...base,
      configuration: {
        recipient: {
          capabilities: {
            stripe_balance: { stripe_transfers: { requested: true } },
          },
        },
      },
      defaults: {
        currency: 'mxn',
        locales: ['es-419'],
        responsibilities: {
          fees_collector: 'application',
          losses_collector: 'application',
        },
      },
      dashboard: 'express',
      include: ['configuration.recipient', 'requirements', 'defaults', 'identity'],
    };
  }

  return {
    ...base,
    configuration: {
      merchant: {
        capabilities: { card_payments: { requested: true } },
      },
      recipient: {
        capabilities: {
          stripe_balance: { stripe_transfers: { requested: true } },
        },
      },
    },
    defaults: {
      currency: 'mxn',
      locales: ['es-419'],
      responsibilities: {
        fees_collector: 'stripe',
        losses_collector: 'stripe',
      },
    },
    dashboard: 'full',
    include: [
      'configuration.merchant',
      'configuration.recipient',
      'requirements',
      'defaults',
      'identity',
    ],
  };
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
      .select('id, usuario_id, stripe_account_id, stripe_onboarded')
      .eq('usuario_id', req.usuario.id)
      .maybeSingle();

    if (!cuidador) {
      return res.status(404).json({ error: 'Perfil de cuidador no encontrado' });
    }

    let accountId = cuidador.stripe_account_id;
    if (!accountId) {
      // Stripe ya no permite crear cuentas Connect nuevas con Accounts v1.
      // Se usa Accounts v2 y se prueban las dos configuraciones válidas según
      // el modelo de responsabilidad que tenga la plataforma en Stripe.
      const correo = req.usuario?.correo || `cuidador-${cuidador.id}@qualify.local`;
      const errores = [];

      for (const modo of ['marketplace', 'managed_risk']) {
        try {
          const account = await stripe.v2.core.accounts.create(
            opcionesCuentaConnect(correo, cuidador.id, modo)
          );
          accountId = account.id;
          break;
        } catch (err) {
          errores.push(`${modo}${err.code ? ` (${err.code})` : ''}: ${err.message}`);
        }
      }

      if (!accountId) {
        throw new Error(`No se pudo crear la cuenta Connect. ${errores.join(' | ')}`);
      }

      await db
        .from('cuidadores')
        .update({ stripe_account_id: accountId })
        .eq('id', cuidador.id);
    }

    // Refresca el estado real de la cuenta antes de mandar al onboarding.
    const cuenta = await stripe.accounts.retrieve(accountId);
    const onboarded = await guardarEstadoConnect(cuidador.id, accountId, cuenta);

    const baseUrl = process.env.FRONTEND_URL || 'https://qualify-mo00.onrender.com';
    const accountLink = await stripe.v2.core.accountLinks.create({
      account: accountId,
      use_case: {
        type: 'account_onboarding',
        account_onboarding: {
          refresh_url: `${baseUrl}?connect=refresh`,
          return_url: `${baseUrl}?connect=success`,
        },
      },
    });

    res.json({
      url: accountLink.url,
      stripe_account_id: accountId,
      stripe_onboarded: onboarded,
      requisitos_pendientes: cuenta.requirements?.currently_due || [],
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// GET /api/pagos/connect/estado
async function estadoConnect(req, res) {
  try {
    const stripe = obtenerStripe();
    if (!stripe) {
      return res.status(503).json({ error: 'STRIPE_SECRET_KEY no configurada en el servidor' });
    }

    const { data: cuidador } = await db
      .from('cuidadores')
      .select('id, stripe_account_id, stripe_onboarded')
      .eq('usuario_id', req.usuario.id)
      .maybeSingle();

    if (!cuidador) {
      return res.status(404).json({ error: 'Perfil de cuidador no encontrado' });
    }

    if (!cuidador.stripe_account_id) {
      return res.json({
        conectado: false,
        stripe_onboarded: false,
        stripe_account_id: null,
        requisitos_pendientes: [],
      });
    }

    const cuenta = await stripe.accounts.retrieve(cuidador.stripe_account_id);
    const onboarded = await guardarEstadoConnect(
      cuidador.id,
      cuidador.stripe_account_id,
      cuenta
    );

    res.json({
      conectado: onboarded,
      stripe_onboarded: onboarded,
      stripe_account_id: cuidador.stripe_account_id,
      details_submitted: Boolean(cuenta.details_submitted),
      payouts_enabled: Boolean(cuenta.payouts_enabled),
      requisitos_pendientes: cuenta.requirements?.currently_due || [],
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

function obtenerProximoMartes(desde = new Date()) {
  const fecha = new Date(desde);
  const dia = fecha.getDay(); // 0=Dom, 1=Lun, 2=Mar...
  const diasHastaMartes = (2 - dia + 7) % 7 || 7;
  fecha.setDate(fecha.getDate() + diasHastaMartes);
  return fecha.toISOString().slice(0, 10);
}

// GET /api/pagos/cuidador/resumen
async function resumenCuidador(req, res) {
  try {
    const { data: cuidador, error: errCuidador } = await db
      .from('cuidadores')
      .select('id, usuario_id, titulo, stripe_account_id')
      .eq('usuario_id', req.usuario.id)
      .maybeSingle();

    if (errCuidador) return res.status(500).json({ error: errCuidador.message });
    if (!cuidador) {
      return res.status(404).json({ error: 'Perfil de cuidador no encontrado' });
    }

    const { data: servicios, error } = await db
      .from('servicios')
      .select('id, total, monto_plataforma, monto_cuidador, estado, estado_pago, pagado_en, liquidado_en, creado_en, abuelos(nombre)')
      .eq('cuidador_id', cuidador.id)
      .order('creado_en', { ascending: false });

    if (error) return res.status(500).json({ error: error.message });

    let acumuladoPorCobrar = 0;
    let totalLiquidado = 0;
    let serviciosPendientesPago = 0;

    const historial = (servicios || []).map((s) => {
      const { montoTotal, comisionPlataforma, montoCuidador } = calcularDesglose(s.total || 0);
      const neto = Number(s.monto_cuidador ?? montoCuidador);
      const comision = Number(s.monto_plataforma ?? comisionPlataforma);
      const estadoPago = s.estado_pago || 'pendiente';

      if (estadoPago === 'pagado') {
        acumuladoPorCobrar += neto;
        serviciosPendientesPago += 1;
      } else if (estadoPago === 'liquidado') {
        totalLiquidado += neto;
      }

      return {
        servicio_id: s.id,
        abuelo_nombre: s.abuelos?.nombre || 'Paciente',
        total: montoTotal,
        comision_plataforma: comision,
        monto_cuidador: neto,
        estado_servicio: s.estado || 'pendiente',
        estado_pago: estadoPago,
        pagado_en: s.pagado_en || null,
        liquidado_en: s.liquidado_en || null,
        creado_en: s.creado_en,
      };
    });

    res.json({
      cuidador_id: cuidador.id,
      acumulado_por_cobrar: Math.round(acumuladoPorCobrar * 100) / 100,
      total_liquidado: Math.round(totalLiquidado * 100) / 100,
      servicios_pendientes_pago: serviciosPendientesPago,
      dia_pago: 'Martes',
      proximo_pago_fecha: obtenerProximoMartes(),
      comision_porcentaje: COMISION_PORCENTAJE,
      historial,
    });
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

    const [{ data: usuarios }, { data: historial }, { data: cuidadoresStripe }] = await Promise.all([
      db.from('usuarios').select('id, nombre, correo'),
      db
        .from('pagos_historial')
        .select('servicio_id, ultimos_4, marca_tarjeta, estado, creado_en')
        .order('creado_en', { ascending: false }),
      db.from('cuidadores').select('id, stripe_account_id, stripe_onboarded'),
    ]);

    const usuariosMap = new Map((usuarios || []).map((u) => [String(u.id), u]));
    const historialMap = new Map();
    for (const pago of historial || []) {
      const key = String(pago.servicio_id);
      if (!historialMap.has(key)) historialMap.set(key, pago);
    }
    const cuidadoresStripeMap = new Map(
      (cuidadoresStripe || []).map((c) => [String(c.id), c])
    );

    const items = (servicios || []).map((s) => {
      const { montoTotal, comisionPlataforma, montoCuidador } = calcularDesglose(s.total || 0);
      const familiar = usuariosMap.get(String(s.abuelos?.familiar_id));
      const cuidadorUsr = usuariosMap.get(String(s.cuidadores?.usuario_id));
      const cuidadorId = s.cuidador_id || s.cuidadores?.id || null;
      const cuidadorStripe = cuidadoresStripeMap.get(String(cuidadorId));
      const pagoHistorial = historialMap.get(String(s.id));
      const metodoPago = pagoHistorial && (pagoHistorial.marca_tarjeta || pagoHistorial.ultimos_4)
        ? {
            marca: pagoHistorial.marca_tarjeta || null,
            ultimos_4: pagoHistorial.ultimos_4 || null,
          }
        : null;

      return {
        servicio_id: s.id,
        cuidador_id: cuidadorId,
        abuelo_nombre: s.abuelos?.nombre || 'Paciente',
        familiar_nombre: familiar?.nombre || 'Familiar',
        cuidador_nombre: cuidadorUsr?.nombre || 'Cuidador',
        cuidador_correo: cuidadorUsr?.correo || '',
        cuidador_titulo: s.cuidadores?.titulo || '',
        total: montoTotal,
        monto_plataforma: Number(s.monto_plataforma ?? comisionPlataforma),
        monto_cuidador: Number(s.monto_cuidador ?? montoCuidador),
        estado_servicio: s.estado || 'pendiente',
        estado_pago: s.estado_pago || 'pendiente',
        stripe_payment_intent_id: s.stripe_payment_intent_id || null,
        metodo_pago: metodoPago,
        stripe_onboarded: Boolean(cuidadorStripe?.stripe_onboarded),
        pago_automatico: Boolean(cuidadorStripe?.stripe_account_id && cuidadorStripe.stripe_onboarded),
        pagado_en: s.pagado_en || null,
        liquidado_en: s.liquidado_en || null,
        creado_en: s.creado_en,
      };
    });

    const cuidadoresMap = new Map();
    for (const item of items) {
      if (!item.cuidador_id) continue;
      const key = String(item.cuidador_id);
      if (!cuidadoresMap.has(key)) {
        cuidadoresMap.set(key, {
          cuidador_id: item.cuidador_id,
          cuidador_nombre: item.cuidador_nombre,
          cuidador_correo: item.cuidador_correo,
          stripe_onboarded: item.stripe_onboarded,
          pago_automatico: item.pago_automatico,
          acumulado_por_pagar: 0,
          total_liquidado: 0,
          servicios_por_liquidar: 0,
          servicios_pagados: 0,
        });
      }
      const entry = cuidadoresMap.get(key);
      if (item.estado_pago === 'pagado') {
        entry.acumulado_por_pagar += item.monto_cuidador;
        entry.servicios_por_liquidar += 1;
        entry.servicios_pagados += 1;
      } else if (item.estado_pago === 'liquidado') {
        entry.total_liquidado += item.monto_cuidador;
        entry.servicios_pagados += 1;
      }
    }

    const acumuladoCuidadores = Array.from(cuidadoresMap.values())
      .map((c) => ({
        ...c,
        acumulado_por_pagar: Math.round(c.acumulado_por_pagar * 100) / 100,
        total_liquidado: Math.round(c.total_liquidado * 100) / 100,
      }))
      .sort((a, b) => b.acumulado_por_pagar - a.acumulado_por_pagar);

    const totales = items.reduce(
      (acc, item) => {
        acc.servicios_totales += 1;
        if (item.estado_pago === 'pagado' || item.estado_pago === 'liquidado') {
          acc.total_cobrado += item.total;
          acc.comision_total += item.monto_plataforma;
          acc.total_pagado += item.total;
        }
        if (item.estado_pago === 'pendiente') {
          acc.total_pendiente += item.total;
          acc.servicios_pendientes += 1;
        }
        if (item.estado_pago === 'pagado') {
          acc.por_liquidar += item.monto_cuidador;
        }
        if (item.estado_pago === 'liquidado') {
          acc.total_liquidado += item.monto_cuidador;
        }
        if (item.estado_pago === 'en_proceso') {
          acc.en_proceso += 1;
          acc.total_en_proceso += item.total;
        }
        return acc;
      },
      {
        total_cobrado: 0,
        comision_total: 0,
        por_liquidar: 0,
        en_proceso: 0,
        total_pendiente: 0,
        total_pagado: 0,
        total_liquidado: 0,
        total_en_proceso: 0,
        servicios_totales: 0,
        servicios_pendientes: 0,
      }
    );

    res.json({
      totales,
      dia_pago: 'Martes',
      proximo_pago_fecha: obtenerProximoMartes(),
      acumulado_cuidadores: acumuladoCuidadores,
      pagos: items,
      automatizacion: pagosAutomaticos.obtenerEstado(),
    });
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

    if (estadoPago === 'pagado' && data) {
      await pagosAutomaticos.registrarHistorial(data, null);
    }

    emitirEstadoPago(req, {
      servicio_id: Number(req.params.servicio_id),
      estado_pago: estadoPago,
    });

    res.json({ mensaje: `Pago marcado como ${estadoPago}`, servicio: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// POST /api/pagos/admin/liquidar-cuidador/:cuidador_id
async function liquidarCuidadorAdmin(req, res) {
  try {
    if (!esAdmin(req.usuario)) {
      return res.status(403).json({ error: 'Solo administradores pueden liquidar pagos' });
    }

    const cuidadorId = Number(req.params.cuidador_id);
    if (!cuidadorId) {
      return res.status(400).json({ error: 'cuidador_id inválido' });
    }

    const resultado = await pagosAutomaticos.liquidarCuidadorAhora(cuidadorId, req.app.get('io'));

    res.json({
      mensaje: `Se liquidaron ${resultado.liquidados} servicio(s) del cuidador`,
      servicios_liquidados: resultado.liquidados,
      monto_liquidado: resultado.monto_liquidado || 0,
      resultado,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// POST /api/pagos/admin/sincronizar
async function sincronizarAdmin(req, res) {
  try {
    if (!esAdmin(req.usuario)) {
      return res.status(403).json({ error: 'Solo administradores pueden ejecutar la sincronización de pagos' });
    }

    const resultado = await pagosAutomaticos.ejecutarCiclo(req.app.get('io'));
    res.json({
      mensaje: 'Automatización de pagos ejecutada',
      resultado,
      automatizacion: pagosAutomaticos.obtenerEstado(),
    });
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
  estadoConnect,
  resumenCuidador,
  resumenAdmin,
  actualizarEstadoAdmin,
  liquidarCuidadorAdmin,
  sincronizarAdmin,
};
