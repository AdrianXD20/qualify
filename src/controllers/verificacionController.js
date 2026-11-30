const { supabaseAdmin } = require('../config/supabase');
const { esquemaSubirDocumentos, esquemaRevisar } = require('../models/Verificacion');

const BUCKET_DOCUMENTOS = 'documentos-cuidadores';
const EXTENSIONES_POR_MIME = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

async function asegurarBucketDocumentos() {
  const { data: buckets, error } = await supabaseAdmin.storage.listBuckets();
  if (error) return;
  const existe = (buckets || []).some((b) => b.name === BUCKET_DOCUMENTOS);
  if (!existe) {
    await supabaseAdmin.storage.createBucket(BUCKET_DOCUMENTOS, { public: false });
  }
}

async function subirArchivoStorage(ruta, archivo) {
  const contentType = archivo.mimetype || 'image/jpeg';
  const { error } = await supabaseAdmin.storage
    .from(BUCKET_DOCUMENTOS)
    .upload(ruta, archivo.buffer, {
      contentType,
      upsert: true,
    });

  if (error) {
    throw new Error(`Error al subir archivo (${ruta}): ${error.message}`);
  }

  const { data: signed, error: urlError } = await supabaseAdmin.storage
    .from(BUCKET_DOCUMENTOS)
    .createSignedUrl(ruta, 604800); // 7 días

  if (urlError || !signed?.signedUrl) {
    throw new Error(`No se pudo generar URL firmada para ${ruta}`);
  }

  return signed.signedUrl;
}

async function subirDocumentos(req, res) {
  try {
    const { error: valError } = esquemaSubirDocumentos.validate(req.body);
    if (valError) return res.status(400).json({ error: valError.details[0].message });

    const cuidador_id = Number(req.body.cuidador_id);

    const ineFile = req.files?.archivo_ine?.[0];
    const selfieFile = req.files?.archivo_selfie?.[0];

    if (!ineFile || !selfieFile) {
      return res.status(400).json({ error: 'Debes enviar archivo_ine y archivo_selfie' });
    }

    if (!ineFile.buffer || !selfieFile.buffer) {
      return res.status(400).json({ error: 'Los archivos enviados están vacíos o corruptos' });
    }

    if (!supabaseAdmin) {
      return res.status(500).json({ error: 'SUPABASE_SERVICE_ROLE_KEY no configurada en el servidor' });
    }

    await asegurarBucketDocumentos();

    const timestamp = Date.now();
    const extINE = EXTENSIONES_POR_MIME[ineFile.mimetype] || 'jpg';
    const extSelfie = EXTENSIONES_POR_MIME[selfieFile.mimetype] || 'jpg';
    const rutaINE = `cuidadores/${cuidador_id}/ine_${timestamp}.${extINE}`;
    const rutaSelfie = `cuidadores/${cuidador_id}/selfie_${timestamp}.${extSelfie}`;

    const [documento_ine_url, selfie_url] = await Promise.all([
      subirArchivoStorage(rutaINE, ineFile),
      subirArchivoStorage(rutaSelfie, selfieFile),
    ]);

    const { data: existente } = await supabaseAdmin
      .from('verificaciones_cuidador')
      .select('id')
      .eq('cuidador_id', cuidador_id)
      .maybeSingle();

    const payload = {
      cuidador_id,
      estado: 'pendiente',
      documento_ine_url,
      selfie_url,
      motivo_rechazo: null,
    };

    const { data: verificacion, error } = existente
      ? await supabaseAdmin
          .from('verificaciones_cuidador')
          .update(payload)
          .eq('id', existente.id)
          .select()
          .single()
      : await supabaseAdmin
          .from('verificaciones_cuidador')
          .insert([payload])
          .select()
          .single();

    if (error) throw error;

    res.json({
      mensaje: 'Documentos subidos. En revisión manual.',
      verificacion_id: verificacion?.id,
      documento_ine_url,
      selfie_url,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

async function revisar(req, res) {
  try {
    const { error: valError } = esquemaRevisar.validate(req.body);
    if (valError) return res.status(400).json({ error: valError.details[0].message });

    const { verificacion_id, estado, motivo_rechazo } = req.body;
    const admin_id = req.usuario.id;

    const { data: verif } = await supabaseAdmin
      .from('verificaciones_cuidador')
      .select('cuidador_id')
      .eq('id', verificacion_id)
      .single();

    if (!verif) {
      return res.status(404).json({ error: 'Verificación no encontrada' });
    }

    const { error } = await supabaseAdmin
      .from('verificaciones_cuidador')
      .update({
        estado,
        motivo_rechazo: estado === 'rechazado' ? motivo_rechazo : null,
        revisado_por: admin_id,
        revisado_en: new Date().toISOString(),
      })
      .eq('id', verificacion_id);

    if (error) return res.status(400).json({ error: error.message });

    if (estado === 'aprobado') {
      await supabaseAdmin
        .from('cuidadores')
        .update({ verificado: true })
        .eq('id', verif.cuidador_id);
    }

    res.json({ mensaje: `Verificación ${estado}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

async function listarPendientes(req, res) {
  try {
    if (!supabaseAdmin) {
      return res.status(500).json({ error: 'SUPABASE_SERVICE_ROLE_KEY no configurada en el servidor' });
    }

    const { data, error } = await supabaseAdmin
      .from('verificaciones_cuidador')
      .select('*, cuidadores(*, usuarios(id, nombre, correo, telefono))')
      .eq('estado', 'pendiente');

    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

module.exports = { subirDocumentos, revisar, listarPendientes };
