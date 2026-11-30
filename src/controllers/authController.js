const { db } = require('../config/supabase');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'qualify-secret-key-cambiar-en-produccion';
const JWT_EXPIRES_IN = '1h';
const RESET_EXPIRES_IN = '15m';
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function enviarCorreoRecuperacion(usuario, resetToken) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.info(`[recuperar-password] Token generado para usuario ${usuario.id} (sin RESEND_API_KEY configurada)`);
    return false;
  }

  const from = process.env.EMAIL_FROM || 'Qualify <onboarding@resend.dev>';
  const appUrl = process.env.FRONTEND_URL || 'https://qualify-mo00.onrender.com';
  const resetUrl = `${appUrl}/restablecer-password?token=${encodeURIComponent(resetToken)}`;

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [usuario.correo],
      subject: 'Recupera tu contraseña en Qualify',
      html: `
        <p>Hola ${usuario.nombre || ''},</p>
        <p>Recibimos una solicitud para restablecer tu contraseña en <strong>Qualify</strong>.</p>
        <p>Usa este token en la app o entra al siguiente enlace (válido por 15 minutos):</p>
        <p><a href="${resetUrl}">${resetUrl}</a></p>
        <p>Código de recuperación: <code>${resetToken}</code></p>
        <p>Si no solicitaste este cambio, puedes ignorar este correo.</p>
      `,
    }),
  });

  if (!response.ok) {
    const detalle = await response.text().catch(() => '');
    console.warn(`[recuperar-password] Error enviando correo con Resend: ${response.status} ${detalle}`);
    return false;
  }

  return true;
}

async function login(req, res) {
  try {
    const { correo, password } = req.body;

    if (!correo || !password) {
      return res.status(400).json({ error: 'Correo y contraseña son requeridos' });
    }

    // Buscar usuario por correo
    const { data: usuario, error } = await db
      .from('usuarios')
      .select('id, rol, nombre, correo, password, telefono')
      .eq('correo', correo)
      .single();

    if (error || !usuario) {
      return res.status(401).json({ error: 'Credenciales incorrectas' });
    }

    // Verificar contraseña con bcrypt
    const passwordValida = await bcrypt.compare(password, usuario.password);
    if (!passwordValida) {
      return res.status(401).json({ error: 'Credenciales incorrectas' });
    }

    // Generar token JWT
    const token = jwt.sign(
      { id: usuario.id, rol: usuario.rol, correo: usuario.correo },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    // No devolver el password hash
    const { password: _, ...usuarioSinPassword } = usuario;

    res.json({
      mensaje: 'Inicio de sesión exitoso',
      token,
      usuario: usuarioSinPassword,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

async function me(req, res) {
  try {
    const { data: usuario, error } = await db
      .from('usuarios')
      .select('id, rol, nombre, correo, telefono, creado_en')
      .eq('id', req.usuario.id)
      .single();

    if (error || !usuario) {
      return res.status(404).json({ error: 'Usuario no encontrado' });
    }

    res.json(usuario);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

async function recuperarPassword(req, res) {
  try {
    const correo = String(req.body?.correo || '').trim().toLowerCase();

    if (!correo || correo.length > 254 || !EMAIL_REGEX.test(correo)) {
      return res.status(400).json({ error: 'Ingresa un correo electrónico válido' });
    }

    const { data: usuario } = await db
      .from('usuarios')
      .select('id, nombre, correo, password')
      .eq('correo', correo)
      .maybeSingle();

    const mensaje = 'Si ese correo existe en Qualify, recibirás instrucciones para restablecer tu contraseña.';

    if (!usuario) {
      return res.json({ mensaje });
    }

    // Firmar con el hash actual invalida el token en cuanto cambie la contraseña.
    const resetToken = jwt.sign(
      { id: usuario.id, purpose: 'password_reset' },
      `${JWT_SECRET}:${usuario.password}`,
      { expiresIn: RESET_EXPIRES_IN }
    );

    const enviado = await enviarCorreoRecuperacion(usuario, resetToken);

    const respuesta = { mensaje };
    if (!enviado && process.env.NODE_ENV !== 'production') {
      respuesta.reset_token_dev = resetToken;
    }

    res.json(respuesta);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

async function restablecerPassword(req, res) {
  try {
    const token = String(req.body?.token || '').trim();
    const nuevaPassword = String(req.body?.nueva_password || '');

    if (!token) {
      return res.status(400).json({ error: 'El token de recuperación es requerido' });
    }

    if (nuevaPassword.length < 8 || nuevaPassword.length > 72) {
      return res.status(400).json({ error: 'La contraseña debe tener entre 8 y 72 caracteres' });
    }

    const decoded = jwt.decode(token);
    if (!decoded || typeof decoded !== 'object' || !decoded.id || decoded.purpose !== 'password_reset') {
      return res.status(400).json({ error: 'Token de recuperación inválido' });
    }

    const { data: usuario, error: userError } = await db
      .from('usuarios')
      .select('id, password')
      .eq('id', decoded.id)
      .maybeSingle();

    if (userError || !usuario) {
      return res.status(400).json({ error: 'Token de recuperación inválido o expirado' });
    }

    try {
      const payload = jwt.verify(token, `${JWT_SECRET}:${usuario.password}`);
      if (payload.purpose !== 'password_reset') {
        return res.status(400).json({ error: 'Token de recuperación inválido' });
      }
    } catch {
      return res.status(400).json({ error: 'Token de recuperación inválido o expirado' });
    }

    const passwordHash = await bcrypt.hash(nuevaPassword, 10);
    const { error: updateError } = await db
      .from('usuarios')
      .update({ password: passwordHash })
      .eq('id', usuario.id);

    if (updateError) {
      return res.status(500).json({ error: 'No se pudo actualizar la contraseña' });
    }

    res.json({ mensaje: 'Contraseña actualizada correctamente' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

module.exports = { login, me, recuperarPassword, restablecerPassword };
