const { db, supabaseAdmin } = require('../config/supabase');
const { esquemaCuidador } = require('../models/Cuidador');
const { esAdmin, igual, soloCampos } = require('../utils/acceso');
const { redondearCoordenadas, servicioEnCurso, refrescarDireccionLibre } = require('../utils/geolocalizacion');

// Una ubicación deja de mostrarse si el cuidador no la actualiza en 2 minutos.
const MAX_ANTIGUEDAD_MS = 2 * 60 * 1000;
// El admin puede ver la última ubicación conocida (reportada durante un
// servicio) aunque no haya un GPS libre reciente, con hasta 7 días de antigüedad.
const MAX_ULTIMA_UBICACION_MS = 7 * 24 * 60 * 60 * 1000;
const BUCKET_FOTOS = 'fotos-perfil';
const EXTENSIONES_FOTO = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

async function asegurarBucketFotos() {
  if (!supabaseAdmin) return false;
  const { data: buckets, error } = await supabaseAdmin.storage.listBuckets();
  if (error) return false;
  const existe = (buckets || []).some((b) => b.name === BUCKET_FOTOS);
  if (!existe) {
    const { error: createError } = await supabaseAdmin.storage.createBucket(BUCKET_FOTOS, { public: true });
    if (createError) return false;
  }
  return true;
}

async function obtenerMapaFotosCuidadores() {
  const mapa = new Map();
  if (!supabaseAdmin) return mapa;
  try {
    const { data: archivos, error } = await supabaseAdmin.storage
      .from(BUCKET_FOTOS)
      .list('cuidadores', { limit: 1000 });
    if (error || !archivos) return mapa;
    for (const archivo of archivos) {
      const match = /^perfil_(\d+)\.(jpg|jpeg|png|webp)$/i.exec(archivo.name);
      if (!match) continue;
      const cuidadorId = match[1];
      const { data: pub } = supabaseAdmin.storage
        .from(BUCKET_FOTOS)
        .getPublicUrl(`cuidadores/${archivo.name}`);
      if (pub?.publicUrl) {
        const version = archivo.updated_at ? new Date(archivo.updated_at).getTime() : Date.now();
        mapa.set(cuidadorId, `${pub.publicUrl}?v=${version}`);
      }
    }
  } catch {
    // Si aún no existe el bucket, devolvemos mapa vacío sin romper el listado
  }
  return mapa;
}

async function listar(req, res) {
  const [{ data, error }, fotosMap] = await Promise.all([
    db.from('cuidadores').select('*'),
    obtenerMapaFotosCuidadores(),
  ]);
  if (error) return res.status(500).json({ error: error.message });
  res.json((data || []).map((c) => ({ ...c, foto_url: fotosMap.get(String(c.id)) || null })));
}

async function obtenerCuidadoresDisponibles({ soloConUbicacion = true } = {}) {
  const { data: cuidadores, error } = await db
    .from('cuidadores')
    .select('id, usuario_id, titulo, descripcion, especialidades, tarifa_hora, anios_experiencia')
    .eq('disponible', true)
    .eq('verificado', true);

  if (error) throw error;
  if (!cuidadores || cuidadores.length === 0) return [];

  const ids = cuidadores.map((cuidador) => cuidador.id);
  const [{ data: ubicaciones, error: ubicacionesError }, { data: servicios, error: serviciosError }] =
    await Promise.all([
      db
        .from('ubicaciones_libres')
        .select('cuidador_id, latitud, longitud, precision_metros, direccion_formateada, actualizado_en')
        .in('cuidador_id', ids),
      db
        .from('servicios')
        .select('cuidador_id, inicio, fin')
        .eq('estado', 'activo')
        .in('cuidador_id', ids),
    ]);

  if (ubicacionesError) throw ubicacionesError;
  if (serviciosError) throw serviciosError;

  const ahora = Date.now();
  const ocupados = new Set(
    (servicios || [])
      .filter((servicio) => servicioEnCurso(servicio, ahora))
      .map((servicio) => String(servicio.cuidador_id))
  );

  const ubicacionesVigentes = new Map(
    (ubicaciones || [])
      .filter((ubicacion) => {
        const antiguedad = ahora - new Date(ubicacion.actualizado_en).getTime();
        return antiguedad >= 0 && antiguedad <= MAX_ANTIGUEDAD_MS;
      })
      .map((ubicacion) => [String(ubicacion.cuidador_id), ubicacion])
  );

  const libres = cuidadores.filter(
    (cuidador) =>
      !ocupados.has(String(cuidador.id)) &&
      (!soloConUbicacion || ubicacionesVigentes.has(String(cuidador.id)))
  );

  if (libres.length === 0) return [];

  const [{ data: usuarios, error: usuariosError }, fotosMap] = await Promise.all([
    db
      .from('usuarios')
      .select('id, nombre')
      .in('id', libres.map((cuidador) => cuidador.usuario_id)),
    obtenerMapaFotosCuidadores(),
  ]);

  if (usuariosError) throw usuariosError;

  const nombres = new Map((usuarios || []).map((usuario) => [String(usuario.id), usuario.nombre]));

  return libres.map((cuidador) => {
    const ubicacion = ubicacionesVigentes.get(String(cuidador.id));
    const coordenadas = ubicacion
      ? redondearCoordenadas(ubicacion.latitud, ubicacion.longitud)
      : { latitud: null, longitud: null, precision_metros: null };

    return {
      cuidador_id: cuidador.id,
      nombre: nombres.get(String(cuidador.usuario_id)) || 'Cuidador',
      foto_url: fotosMap.get(String(cuidador.id)) || null,
      titulo: cuidador.titulo,
      descripcion: cuidador.descripcion,
      especialidades: cuidador.especialidades,
      tarifa_hora: cuidador.tarifa_hora,
      anios_experiencia: cuidador.anios_experiencia,
      disponible: true,
      latitud: coordenadas.latitud,
      longitud: coordenadas.longitud,
      precision_metros: coordenadas.precision_metros,
      direccion_formateada: ubicacion?.direccion_formateada || null,
      actualizado_en: ubicacion?.actualizado_en || null,
      ubicacion_disponible: Boolean(ubicacion),
    };
  });
}

async function listarDisponibles(req, res) {
  try {
    res.json(await obtenerCuidadoresDisponibles());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// Para el panel de admin: última posición conocida de cada cuidador, tomada del
// seguimiento de sus servicios. No se usa en el mapa público de la app.
async function obtenerUltimasUbicacionesConocidas(ids) {
  const mapa = new Map();
  if (!ids.length) return mapa;

  const resultados = await Promise.all(
    ids.map(async (cuidadorId) => {
      const { data, error } = await db
        .from('ubicaciones')
        .select('cuidador_id, latitud, longitud, precision_metros, fecha')
        .eq('cuidador_id', cuidadorId)
        .order('fecha', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error || !data) return null;
      return data;
    })
  );

  for (const ubicacion of resultados) {
    if (!ubicacion) continue;
    mapa.set(String(ubicacion.cuidador_id), ubicacion);
  }
  return mapa;
}

async function obtener(req, res) {
  const [{ data, error }, fotosMap] = await Promise.all([
    db.from('cuidadores').select('*').eq('id', req.params.id).single(),
    obtenerMapaFotosCuidadores(),
  ]);
  if (error) return res.status(404).json({ error: 'Cuidador no encontrado' });
  res.json({ ...data, foto_url: fotosMap.get(String(data.id)) || null });
}

async function crear(req, res) {
  const { error } = esquemaCuidador.validate(req.body);
  if (error) return res.status(400).json({ error: error.details[0].message });

  // El registro público no permite autoasignarse "verificado".
  const cuerpo = { ...req.body };
  if (!esAdmin(req.usuario)) cuerpo.verificado = false;

  const { data, error: dbError } = await db
    .from('cuidadores')
    .insert([cuerpo])
    .select()
    .single();

  if (dbError) return res.status(400).json({ error: dbError.message });
  res.status(201).json(data);
}

async function actualizar(req, res) {
  const { data: cuidador } = await db
    .from('cuidadores')
    .select('id, usuario_id')
    .eq('id', req.params.id)
    .single();

  if (!cuidador) return res.status(404).json({ error: 'Cuidador no encontrado' });
  if (!esAdmin(req.usuario) && !igual(cuidador.usuario_id, req.usuario.id)) {
    return res.status(403).json({ error: 'No puedes modificar este cuidador' });
  }

  const camposPermitidos = esAdmin(req.usuario)
    ? ['cedula', 'titulo', 'rfc', 'verificado', 'descripcion', 'anios_experiencia', 'tarifa_hora', 'especialidades']
    : ['cedula', 'titulo', 'rfc', 'descripcion', 'anios_experiencia', 'tarifa_hora', 'especialidades'];
  const cambios = soloCampos(req.body, camposPermitidos);

  if (Object.keys(cambios).length === 0) {
    return res.status(400).json({ error: 'No hay campos válidos para actualizar' });
  }

  const { data, error } = await db
    .from('cuidadores')
    .update(cambios)
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
}

async function eliminar(req, res) {
  const { data: cuidador } = await db
    .from('cuidadores')
    .select('id, usuario_id')
    .eq('id', req.params.id)
    .single();

  if (!cuidador) return res.status(404).json({ error: 'Cuidador no encontrado' });
  if (!esAdmin(req.usuario) && !igual(cuidador.usuario_id, req.usuario.id)) {
    return res.status(403).json({ error: 'No puedes eliminar este cuidador' });
  }

  // Al eliminar el perfil también se borra su ubicación pública.
  await db.from('ubicaciones_libres').delete().eq('cuidador_id', req.params.id);

  const { error } = await db.from('cuidadores').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ mensaje: 'Cuidador eliminado' });
}

// GET /api/cuidadores/mapa
// Devuelve solo cuidadores verificados, disponibles, con ubicación reciente
// y sin un servicio activo en este momento.
async function mapa(req, res) {
  try {
    const paraAdmin = esAdmin(req.usuario);
    // El admin ve a todos los cuidadores activos aunque no hayan reportado GPS
    // reciente; la app (familias/cuidadores) mantiene el filtro estricto.
    const cuidadores = await obtenerCuidadoresDisponibles({
      soloConUbicacion: !paraAdmin,
    });

    if (!paraAdmin) return res.json(cuidadores);

    const sinUbicacionReciente = cuidadores.filter((c) => !c.ubicacion_disponible);
    if (sinUbicacionReciente.length > 0) {
      const ultimas = await obtenerUltimasUbicacionesConocidas(
        sinUbicacionReciente.map((c) => c.cuidador_id)
      );
      const ahora = Date.now();

      for (const cuidador of sinUbicacionReciente) {
        const ubicacion = ultimas.get(String(cuidador.cuidador_id));
        if (!ubicacion) continue;

        const fecha = new Date(ubicacion.fecha).getTime();
        if (!Number.isFinite(fecha) || ahora - fecha > MAX_ULTIMA_UBICACION_MS) continue;
        if (ubicacion.latitud == null || ubicacion.longitud == null) continue;

        const coordenadas = redondearCoordenadas(ubicacion.latitud, ubicacion.longitud);
        cuidador.latitud = coordenadas.latitud;
        cuidador.longitud = coordenadas.longitud;
        cuidador.precision_metros = coordenadas.precision_metros;
        cuidador.actualizado_en = new Date(fecha).toISOString();
        cuidador.ubicacion_origen = 'ultima_conocida';
      }
    }

    res.json(cuidadores);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// PUT /api/cuidadores/:id/disponible
async function cambiarDisponible(req, res) {
  const { disponible } = req.body;

  if (typeof disponible !== 'boolean') {
    return res.status(400).json({ error: 'El campo "disponible" debe ser true o false' });
  }

  const { data: cuidador } = await db
    .from('cuidadores')
    .select('id, usuario_id, verificado, disponible')
    .eq('id', req.params.id)
    .single();

  if (!cuidador) return res.status(404).json({ error: 'Cuidador no encontrado' });
  if (!esAdmin(req.usuario) && !igual(cuidador.usuario_id, req.usuario.id)) {
    return res.status(403).json({ error: 'No puedes cambiar la disponibilidad de otro cuidador' });
  }

  if (disponible && !cuidador.verificado) {
    return res.status(403).json({ error: 'Tu perfil debe estar verificado para aparecer en el mapa' });
  }

  const cambios = disponible
    ? { disponible: true, disponible_desde: new Date().toISOString() }
    : { disponible: false, disponible_desde: null };

  const { data, error } = await db
    .from('cuidadores')
    .update(cambios)
    .eq('id', req.params.id)
    .select('id, disponible, disponible_desde')
    .single();

  if (error) return res.status(400).json({ error: error.message });

  if (!disponible) {
    await db.from('ubicaciones_libres').delete().eq('cuidador_id', req.params.id);
    const io = req.app.get('io');
    if (io) {
      io.to('cuidadores_libres').emit('cuidador_no_disponible', { cuidador_id: Number(req.params.id) });
    }
  }

  res.json(data);
}

// PUT /api/cuidadores/:id/ubicacion
// El cuidador reporta su ubicación mientras está disponible. Se guarda ya
// redondeada a ~200 m: la posición exacta nunca se almacena ni se expone.
async function reportarUbicacion(req, res) {
  const { latitud, longitud, precision_metros } = req.body;

  if (typeof latitud !== 'number' || typeof longitud !== 'number') {
    return res.status(400).json({ error: 'Latitud y longitud son requeridas' });
  }
  if (latitud < -90 || latitud > 90 || longitud < -180 || longitud > 180) {
    return res.status(400).json({ error: 'Coordenadas fuera de rango' });
  }

  const { data: cuidador } = await db
    .from('cuidadores')
    .select('id, usuario_id, verificado, disponible')
    .eq('id', req.params.id)
    .single();

  if (!cuidador) return res.status(404).json({ error: 'Cuidador no encontrado' });
  if (!esAdmin(req.usuario) && !igual(cuidador.usuario_id, req.usuario.id)) {
    return res.status(403).json({ error: 'No puedes reportar la ubicación de otro cuidador' });
  }

  if (!cuidador.verificado) {
    return res.status(403).json({ error: 'Tu perfil debe estar verificado para compartir ubicación' });
  }

  if (!cuidador.disponible) {
    return res.status(409).json({ error: 'Activa "Estoy disponible" antes de compartir tu ubicación' });
  }

  // Solo una cita en curso impide compartir ubicación. Las citas futuras o ya
  // vencidas que siguen marcadas como "activo" no deben bloquear el GPS.
  const { data: serviciosActivos } = await db
    .from('servicios')
    .select('id, inicio, fin')
    .eq('cuidador_id', req.params.id)
    .eq('estado', 'activo');

  if ((serviciosActivos || []).some((servicio) => servicioEnCurso(servicio))) {
    return res.status(409).json({ error: 'Tienes un servicio en curso; ya no apareces en el mapa' });
  }

  const aproximada = redondearCoordenadas(latitud, longitud);

  const { error } = await db.from('ubicaciones_libres').upsert(
    {
      cuidador_id: Number(req.params.id),
      latitud: aproximada.latitud,
      longitud: aproximada.longitud,
      precision_metros: typeof precision_metros === 'number' ? precision_metros : aproximada.precision_metros,
      actualizado_en: new Date().toISOString(),
    },
    { onConflict: 'cuidador_id' }
  );

  if (error) return res.status(400).json({ error: error.message });

  // La dirección se resuelve en segundo plano (máximo cada 5 min).
  refrescarDireccionLibre(Number(req.params.id), aproximada.latitud, aproximada.longitud);

  const io = req.app.get('io');
  if (io) {
    io.to('cuidadores_libres').emit('ubicacion_cuidador_libre', {
      cuidador_id: Number(req.params.id),
      latitud: aproximada.latitud,
      longitud: aproximada.longitud,
      precision_metros: aproximada.precision_metros,
      actualizado_en: new Date().toISOString(),
    });
  }

  res.json({
    mensaje: 'Ubicación aproximada actualizada',
    cuidador_id: Number(req.params.id),
    latitud: aproximada.latitud,
    longitud: aproximada.longitud,
    precision_metros: aproximada.precision_metros,
  });
}

// POST /api/cuidadores/:id/foto
async function subirFoto(req, res) {
  try {
    if (!supabaseAdmin) {
      return res.status(500).json({ error: 'SUPABASE_SERVICE_ROLE_KEY no configurada en el servidor' });
    }

    const { data: cuidador } = await db
      .from('cuidadores')
      .select('id, usuario_id')
      .eq('id', req.params.id)
      .single();

    if (!cuidador) return res.status(404).json({ error: 'Cuidador no encontrado' });
    if (!esAdmin(req.usuario) && !igual(cuidador.usuario_id, req.usuario.id)) {
      return res.status(403).json({ error: 'No puedes actualizar la foto de otro cuidador' });
    }

    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'Debes enviar una imagen en el campo "foto"' });
    }

    const okBucket = await asegurarBucketFotos();
    if (!okBucket) {
      return res.status(500).json({ error: 'No se pudo preparar el almacenamiento de fotos' });
    }

    const ext = EXTENSIONES_FOTO[req.file.mimetype] || 'jpg';
    const ruta = `cuidadores/perfil_${cuidador.id}.${ext}`;

    // Limpiar posibles extensiones previas del mismo cuidador
    const { data: existentes } = await supabaseAdmin.storage.from(BUCKET_FOTOS).list('cuidadores');
    const aBorrar = (existentes || [])
      .filter((f) => new RegExp(`^perfil_${cuidador.id}\\.`, 'i').test(f.name) && `cuidadores/${f.name}` !== ruta)
      .map((f) => `cuidadores/${f.name}`);
    if (aBorrar.length > 0) {
      await supabaseAdmin.storage.from(BUCKET_FOTOS).remove(aBorrar);
    }

    const { error: uploadError } = await supabaseAdmin.storage
      .from(BUCKET_FOTOS)
      .upload(ruta, req.file.buffer, {
        contentType: req.file.mimetype || 'image/jpeg',
        upsert: true,
      });

    if (uploadError) {
      return res.status(500).json({ error: `Error al subir foto: ${uploadError.message}` });
    }

    const { data: pub } = supabaseAdmin.storage.from(BUCKET_FOTOS).getPublicUrl(ruta);
    const foto_url = `${pub.publicUrl}?v=${Date.now()}`;

    res.json({
      mensaje: 'Foto de perfil actualizada',
      cuidador_id: cuidador.id,
      foto_url,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

module.exports = {
  obtenerCuidadoresDisponibles,
  listar,
  obtener,
  crear,
  actualizar,
  eliminar,
  mapa,
  listarDisponibles,
  cambiarDisponible,
  reportarUbicacion,
  subirFoto,
};
