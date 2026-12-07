const express = require('express');
const multer = require('multer');
const router = express.Router();
const {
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
} = require('../controllers/cuidadoresController');
const { autenticar } = require('../middleware/auth');

const uploadFoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const permitidos = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (permitidos.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Solo se permiten imágenes JPG, PNG o WEBP'));
  },
});

/**
 * @swagger
 * /api/cuidadores:
 *   get:
 *     summary: Listar cuidadores
 *     tags: [Cuidadores]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/', autenticar, listar);

/**
 * @swagger
 * /api/cuidadores/mapa:
 *   get:
 *     summary: Cuidadores libres en el mapa (ubicación aproximada ~200 m)
 *     description: >
 *       Devuelve únicamente cuidadores verificados que activaron "Estoy disponible"
 *       y sin un servicio activo en este momento. Para la app de familias y
 *       cuidadores requiere además una ubicación actualizada en los últimos
 *       2 minutos. Para un administrador incluye también a los cuidadores
 *       activos sin GPS reciente y, si existe, usa su última ubicación conocida
 *       del seguimiento de servicios (hasta 7 días). Las coordenadas vienen
 *       redondeadas a ~200 m.
 *     tags: [Cuidadores libres]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Lista de cuidadores disponibles
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   cuidador_id: { type: integer, example: 3 }
 *                   nombre: { type: string, example: Ana López }
 *                   titulo: { type: string, nullable: true, example: Geriatría }
 *                   descripcion: { type: string, nullable: true }
 *                   especialidades: { type: string, example: Baño, alimentación }
 *                   tarifa_hora: { type: number, example: 150 }
 *                   anios_experiencia: { type: integer, example: 5 }
 *                   latitud: { type: number, nullable: true, example: 19.432 }
 *                   longitud: { type: number, nullable: true, example: -99.133 }
 *                   precision_metros: { type: integer, nullable: true, example: 200 }
 *                   direccion_formateada:
 *                     type: string
 *                     nullable: true
 *                     description: Dirección aproximada; puede ser null mientras el backend la resuelve
 *                     example: Calle 60, Centro, Mérida, Yucatán, 97000, México
 *                   actualizado_en: { type: string, format: date-time, nullable: true }
 *                   ubicacion_disponible:
 *                     type: boolean
 *                     description: true si el cuidador reportó GPS libre en los últimos 2 minutos
 *                   ubicacion_origen:
 *                     type: string
 *                     nullable: true
 *                     description: "ultima_conocida (solo admin) cuando se usa el seguimiento de un servicio"
 */
router.get('/mapa', autenticar, mapa);

/**
 * @swagger
 * /api/cuidadores/disponibles:
 *   get:
 *     summary: Listar cuidadores disponibles ahora con su información pública
 *     description: >
 *       Devuelve perfiles verificados, marcados como disponibles, sin un
 *       servicio activo y con ubicación actualizada en los últimos 2 minutos.
 *       Incluye la información necesaria para consultar el perfil e iniciar
 *       una conversación privada antes de contratar.
 *     tags: [Cuidadores libres]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Lista de cuidadores disponibles; puede estar vacía
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   cuidador_id: { type: integer, example: 3 }
 *                   nombre: { type: string, example: Ana López }
 *                   titulo: { type: string, nullable: true, example: Geriatría }
 *                   descripcion: { type: string, nullable: true }
 *                   especialidades: { type: string, nullable: true, example: Baño, alimentación }
 *                   tarifa_hora: { type: number, nullable: true, example: 150 }
 *                   anios_experiencia: { type: integer, nullable: true, example: 5 }
 *                   disponible: { type: boolean, example: true }
 *                   latitud: { type: number, example: 20.967 }
 *                   longitud: { type: number, example: -89.593 }
 *                   precision_metros: { type: number, example: 200 }
 *                   direccion_formateada: { type: string, nullable: true }
 *                   actualizado_en: { type: string, format: date-time }
 *       401:
 *         description: Token ausente o inválido
 */
router.get('/disponibles', autenticar, listarDisponibles);

/**
 * @swagger
 * /api/cuidadores/{id}/disponible:
 *   put:
 *     summary: Activar o desactivar la disponibilidad del cuidador
 *     description: >
 *       Solo el propio cuidador (o un admin) puede cambiarla. Al desactivarla
 *       se borra su ubicación pública y desaparece del mapa.
 *     tags: [Cuidadores libres]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [disponible]
 *             properties:
 *               disponible: { type: boolean, example: true }
 *     responses:
 *       200:
 *         description: Disponibilidad actualizada
 *       403:
 *         description: Perfil no verificado o sin permisos
 */
router.put('/:id/disponible', autenticar, cambiarDisponible);

/**
 * @swagger
 * /api/cuidadores/{id}/ubicacion:
 *   put:
 *     summary: Reportar la ubicación del cuidador mientras está disponible
 *     description: >
 *       Requiere tener "disponible" activo, el perfil verificado y no tener un
 *       servicio en curso. Las citas futuras o vencidas no bloquean el reporte.
 *       La ubicación se guarda redondeada a ~200 m y se emite por Socket.io al
 *       evento "ubicacion_cuidador_libre" en la sala "cuidadores_libres".
 *     tags: [Cuidadores libres]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [latitud, longitud]
 *             properties:
 *               latitud: { type: number, example: 19.4326 }
 *               longitud: { type: number, example: -99.1332 }
 *               precision_metros: { type: number, example: 10 }
 *     responses:
 *       200:
 *         description: Ubicación aproximada actualizada
 *       409:
 *         description: El cuidador no está disponible o tiene un servicio en curso
 */
router.put('/:id/ubicacion', autenticar, reportarUbicacion);

/**
 * @swagger
 * /api/cuidadores/{id}/foto:
 *   post:
 *     summary: Subir o actualizar foto de perfil del cuidador
 *     tags: [Cuidadores]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [foto]
 *             properties:
 *               foto:
 *                 type: string
 *                 format: binary
 *     responses:
 *       200:
 *         description: Foto de perfil actualizada
 *       400:
 *         description: Archivo inválido o faltante
 *       403:
 *         description: Sin permisos
 */
router.post('/:id/foto', autenticar, uploadFoto.single('foto'), subirFoto);

/**
 * @swagger
 * /api/cuidadores/{id}:
 *   get:
 *     summary: Obtener cuidador por ID
 *     tags: [Cuidadores]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 */
router.get('/:id', autenticar, obtener);

/**
 * @swagger
 * /api/cuidadores:
 *   post:
 *     summary: Crear cuidador (registro público, no requiere token)
 *     description: >
 *       Registra el perfil vinculado a un usuario. Esta ruta es pública y
 *       siempre guarda verificado como false; la verificación se completa
 *       mediante el proceso de revisión administrativa.
 *     tags: [Cuidadores]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [usuario_id]
 *             properties:
 *               usuario_id:
 *                 type: integer
 *                 description: ID del usuario registrado con rol "cuidador"
 *                 example: 5
 *               cedula:
 *                 type: string
 *                 example: "12345678"
 *               titulo:
 *                 type: string
 *                 example: Geriatría
 *               rfc:
 *                 type: string
 *                 example: "GOPA900101ABC"
 *               verificado:
 *                 type: boolean
 *                 description: Se ignora en esta ruta pública; el perfil siempre se crea como no verificado
 *                 example: false
 *               descripcion:
 *                 type: string
 *                 example: Cuidador con experiencia en adultos mayores
 *               anios_experiencia:
 *                 type: integer
 *                 example: 5
 *               tarifa_hora:
 *                 type: number
 *                 example: 150
 *               especialidades:
 *                 type: string
 *                 example: Baño, alimentación, movilización
 *     responses:
 *       201:
 *         description: Cuidador creado
 *       400:
 *         description: Error de validación
 */
router.post('/', crear);

/**
 * @swagger
 * /api/cuidadores/{id}:
 *   put:
 *     summary: Actualizar cuidador
 *     description: >
 *       Actualización parcial del propio perfil. El campo verificado solo lo
 *       puede cambiar un administrador.
 *     tags: [Cuidadores]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               cedula:
 *                 type: string
 *                 example: "12345678"
 *               titulo:
 *                 type: string
 *                 example: Geriatría
 *               rfc:
 *                 type: string
 *                 example: "GOPA900101ABC"
 *               descripcion:
 *                 type: string
 *                 example: Cuidador con experiencia en adultos mayores
 *               anios_experiencia:
 *                 type: integer
 *                 minimum: 0
 *                 example: 5
 *               tarifa_hora:
 *                 type: number
 *                 example: 150
 *               especialidades:
 *                 type: string
 *                 example: Baño, alimentación, movilización
 *               verificado:
 *                 type: boolean
 *                 description: Solo un administrador puede cambiarlo
 *     responses:
 *       200:
 *         description: Cuidador actualizado
 *       403:
 *         description: No puedes modificar este cuidador
 */
router.put('/:id', autenticar, actualizar);

/**
 * @swagger
 * /api/cuidadores/{id}:
 *   delete:
 *     summary: Eliminar cuidador
 *     tags: [Cuidadores]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 */
router.delete('/:id', autenticar, eliminar);

module.exports = router;
