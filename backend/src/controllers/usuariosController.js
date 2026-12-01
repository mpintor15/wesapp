const bcrypt = require('bcrypt');
const db = require('../config/database');
const { createHttpError, handleControllerError, parsePositiveInteger } = require('../utils/http');
const { clearActiveCache } = require('../middleware/permissions');
const { hasPermission, PERMISSIONS } = require('../config/permissions');
const { MODULOS_CUENTA, validateAccesos } = require('../config/cuentaModuloAccess');
const { logAudit, auditFromReq } = require('../utils/audit');
const { assertUsuarioWithoutActivity } = require('../services/usuariosDeletionService');
const { buildPaginationMetadata, normalizePaginationQuery } = require('../utils/pagination');
const usuariosRepository = require('../repositories/usuariosRepository');
const { generateTempPassword } = require('../utils/tempPassword');

const ALLOWED_TYPES = new Set([
  'gerente',
  'secretario',
  'supervisor',
  'contador',
  'guardia',
  'monitorista',
]);
const ROLE_GERENTE = 'gerente';
const ROLE_SECRETARIO = 'secretario';
const ROLE_SUPERVISOR = 'supervisor';
const ROLE_MONITORISTA = 'monitorista';
// Roles que cada tipo de usuario puede asignar (al crear) o gestionar (al editar).
const MANAGEABLE_ROLES = {
  [ROLE_GERENTE]: ALLOWED_TYPES,
  [ROLE_SECRETARIO]: new Set([...ALLOWED_TYPES].filter((tipo) => tipo !== ROLE_GERENTE)),
  [ROLE_SUPERVISOR]: new Set(['guardia']),
};
const COLABORADOR_CONFLICT_MESSAGE = 'El colaborador ya está vinculado a otro usuario';
const ROLE_GUARDIA = 'guardia';

const assertCanManageRole = (req, tipoUsuario) => {
  if (!MANAGEABLE_ROLES[req.user?.tipo_usuario]?.has(tipoUsuario)) {
    throw createHttpError(403, 'No tienes permiso para gestionar usuarios con ese rol');
  }
};

const normalizeUbicacionIds = (value) => [...new Set((value || []).map(Number))];

const assertCanManageAssignments = (req) => {
  if (!hasPermission(req.user, PERMISSIONS.BITACORAS_ASIGNACIONES_ADMINISTRAR)) {
    throw createHttpError(403, 'No tienes permiso para administrar asignaciones');
  }
};

const replaceAssignments = async (client, usuarioId, tipoUsuario, ubicacionIds, createdBy) => {
  const ids = normalizeUbicacionIds(ubicacionIds);
  if (tipoUsuario !== ROLE_GUARDIA && ids.length > 0) {
    throw createHttpError(400, 'Solo los usuarios Guardia pueden tener puntos asignados');
  }
  if (ids.length > 0) {
    const locations = await client.query('SELECT id FROM ubicaciones WHERE id = ANY($1::int[])', [
      ids,
    ]);
    if (locations.rowCount !== ids.length) {
      throw createHttpError(400, 'Una o más ubicaciones no existen');
    }
  }
  await client.query('DELETE FROM usuario_ubicaciones WHERE usuario_id = $1', [usuarioId]);
  for (const ubicacionId of ids) {
    await client.query(
      'INSERT INTO usuario_ubicaciones (usuario_id, ubicacion_id, created_by) VALUES ($1, $2, $3)',
      [usuarioId, ubicacionId, createdBy || null]
    );
  }
  return ids;
};

const getUsuarioSummaryById = (id) => usuariosRepository.findUsuarioSummaryById(id);

const getActiveGerentesCount = () => usuariosRepository.countActiveGerentes(ROLE_GERENTE);

// ============================================
// USUARIOS
// ============================================

const getUsuarios = async (req, res) => {
  try {
    const {
      search,
      tipo_usuario,
      activo,
      colaborador_id: colaboradorIdRaw,
      cuenta_compartida: cuentaCompartidaRaw,
    } = req.query;
    const pagination = normalizePaginationQuery(req.query);

    let tipoUsuario;
    if (tipo_usuario) {
      tipoUsuario = String(tipo_usuario).trim().toLowerCase();
      if (!ALLOWED_TYPES.has(tipoUsuario)) {
        throw createHttpError(400, 'Filtro tipo_usuario inválido');
      }
    }

    let colaboradorId;
    if (colaboradorIdRaw !== undefined) {
      colaboradorId = parsePositiveInteger(
        colaboradorIdRaw,
        'El filtro colaborador_id es inválido'
      );
    }

    let cuentaCompartida;
    if (cuentaCompartidaRaw !== undefined) {
      if (!['true', 'false'].includes(cuentaCompartidaRaw)) {
        throw createHttpError(400, 'Filtro cuenta_compartida inválido. Usa true o false');
      }
      cuentaCompartida = cuentaCompartidaRaw === 'true';
    }

    if (!['pendiente', 'pending', 'true', 'false', undefined].includes(activo)) {
      throw createHttpError(400, 'Filtro activo inválido. Usa true, false o pendiente');
    }

    const result = await usuariosRepository.findUsuarios({
      filters: { search, tipoUsuario, colaboradorId, activo, cuentaCompartida },
      pagination,
    });
    const totalItems = Number(result.rows[0]?.total_count || 0);
    const data = result.rows.map(({ total_count: _totalCount, ...usuario }) => usuario);
    res.json({
      success: true,
      data,
      pagination: buildPaginationMetadata({
        page: pagination.page,
        pageSize: pagination.pageSize,
        totalItems,
      }),
    });
  } catch (error) {
    return handleControllerError(res, error, 'Error al obtener usuarios:');
  }
};

const getUbicacionesAsignables = async (_req, res) => {
  try {
    const result = await usuariosRepository.findUbicacionesAsignables();
    res.json({ success: true, data: result.rows });
  } catch (error) {
    return handleControllerError(res, error, 'Error al obtener ubicaciones asignables:');
  }
};

const getColaboradoresElegibles = async (req, res) => {
  try {
    const usuarioId =
      req.query.usuario_id === undefined
        ? null
        : parsePositiveInteger(req.query.usuario_id, 'El id de usuario es inválido');
    const result = await usuariosRepository.findColaboradoresElegibles(usuarioId);
    res.json({ success: true, data: result.rows });
  } catch (error) {
    return handleControllerError(res, error, 'Error al obtener colaboradores elegibles:');
  }
};

const assertEligibleColaborador = async (executor, colaboradorId, currentUsuarioId = null) => {
  if (colaboradorId === null || colaboradorId === undefined) {
    throw createHttpError(400, 'El colaborador es requerido');
  }
  const result = await executor.query(
    `SELECT c.id, c.estado, c.nombres_completos, u.id AS usuario_id
     FROM colaboradores c
     LEFT JOIN usuarios u ON u.colaborador_id = c.id
     WHERE c.id = $1
     FOR UPDATE OF c`,
    [colaboradorId]
  );
  const colaborador = result.rows[0];
  if (!colaborador) {
    throw createHttpError(400, 'El colaborador seleccionado no existe');
  }
  if (colaborador.usuario_id && Number(colaborador.usuario_id) !== Number(currentUsuarioId)) {
    throw createHttpError(409, COLABORADOR_CONFLICT_MESSAGE);
  }
  if (
    colaborador.estado !== 'activo' &&
    (!currentUsuarioId || Number(colaborador.usuario_id) !== Number(currentUsuarioId))
  ) {
    throw createHttpError(400, 'No se puede vincular un colaborador inactivo');
  }
  return colaborador;
};

// El usuario hereda su nombre del colaborador vinculado: primera palabra = nombre, resto = apellido.
const splitNombreCompleto = (nombresCompletos) => {
  const [nombre, ...resto] = String(nombresCompletos || '')
    .trim()
    .split(/\s+/);
  return { nombre, apellido: resto.join(' ') || nombre };
};

const createUsuario = async (req, res) => {
  try {
    const usuario = typeof req.body?.usuario === 'string' ? req.body.usuario.trim() : '';
    const tipoUsuario =
      typeof req.body?.tipo_usuario === 'string' ? req.body.tipo_usuario.trim().toLowerCase() : '';
    const colaboradorId = req.body?.colaborador_id;
    const hasAssignments = Object.prototype.hasOwnProperty.call(req.body || {}, 'ubicacion_ids');
    const ubicacionIds = req.body?.ubicacion_ids || [];

    if (!usuario || !tipoUsuario || !colaboradorId) {
      return res.status(400).json({
        success: false,
        message: 'Usuario, tipo de usuario y colaborador son requeridos',
      });
    }

    if (!ALLOWED_TYPES.has(tipoUsuario)) {
      return res.status(400).json({ success: false, message: 'Tipo de usuario inválido' });
    }
    assertCanManageRole(req, tipoUsuario);
    if (hasAssignments) {
      assertCanManageAssignments(req);
    }

    const tempPassword = generateTempPassword();
    const password_hash = await bcrypt.hash(tempPassword, 10);

    let createdUsuario;
    await db.transaction(async (client) => {
      const colaborador = await assertEligibleColaborador(client, colaboradorId);
      const { nombre, apellido } = splitNombreCompleto(colaborador.nombres_completos);
      const result = await client.query(
        `INSERT INTO usuarios
           (usuario, password_hash, nombre, apellido, tipo_usuario, colaborador_id, primer_login, activo)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE, TRUE)
         RETURNING id, usuario, nombre, apellido, tipo_usuario, colaborador_id, primer_login, activo`,
        [usuario, password_hash, nombre, apellido, tipoUsuario, colaboradorId]
      );
      createdUsuario = result.rows[0];
      if (hasAssignments) {
        createdUsuario.ubicacion_ids = await replaceAssignments(
          client,
          createdUsuario.id,
          tipoUsuario,
          ubicacionIds,
          req.user?.id
        );
      }
      await logAudit(client, {
        tabla: 'usuarios',
        operacion: 'INSERT',
        registro_id: String(createdUsuario.id),
        datos_nuevos: createdUsuario,
        ...auditFromReq(req),
      });
    });

    res.status(201).json({
      success: true,
      message: 'Usuario creado exitosamente',
      data: { ...createdUsuario, temp_password: tempPassword },
    });
  } catch (error) {
    if (error.code === '23505') {
      if (error.constraint === 'usuarios_colaborador_id_key') {
        return res.status(409).json({ success: false, message: COLABORADOR_CONFLICT_MESSAGE });
      }
      return res.status(409).json({ success: false, message: 'El nombre de usuario ya existe' });
    }
    return handleControllerError(res, error, 'Error al crear usuario:');
  }
};

// Cuentas de módulo (p. ej. "Módulo 1 Monitoreo"): usuarios monitorista sin colaborador.
// Quien concede accesos solo puede dar lo que él mismo tiene.
const assertAccesosPermitidos = (req, accesos) => {
  const error = validateAccesos(accesos, (permiso) => hasPermission(req.user, permiso));
  if (error) {
    throw createHttpError(403, error);
  }
};

const getCatalogoCuentasModulo = (req, res) => {
  const modulos = MODULOS_CUENTA.map((modulo) => ({
    id: modulo.id,
    label: modulo.label,
    tabs: modulo.tabs.map((tab) => ({
      id: tab.id,
      label: tab.label,
      puedeEditar: tab.editar.length > 0,
    })),
  }));
  res.json({ success: true, data: { modulos } });
};

const createCuentaModulo = async (req, res) => {
  try {
    const { usuario, nombre, accesos } = req.body;
    assertAccesosPermitidos(req, accesos);

    const tempPassword = generateTempPassword();
    const password_hash = await bcrypt.hash(tempPassword, 10);

    let created;
    await db.transaction(async (client) => {
      const result = await client.query(
        `INSERT INTO usuarios
           (usuario, password_hash, nombre, apellido, tipo_usuario, es_cuenta_compartida, accesos_cuenta, primer_login, activo)
         VALUES ($1, $2, $3, NULL, $4, TRUE, $5::jsonb, TRUE, TRUE)
         RETURNING id, usuario, nombre, apellido, tipo_usuario, es_cuenta_compartida, accesos_cuenta, colaborador_id, primer_login, activo`,
        [usuario, password_hash, nombre, ROLE_MONITORISTA, JSON.stringify(accesos)]
      );
      created = result.rows[0];
      await logAudit(client, {
        tabla: 'usuarios',
        operacion: 'INSERT',
        registro_id: String(created.id),
        datos_nuevos: created,
        ...auditFromReq(req),
      });
    });

    res.status(201).json({
      success: true,
      message: 'Cuenta de módulo creada exitosamente',
      data: { ...created, temp_password: tempPassword },
    });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ success: false, message: 'El nombre de usuario ya existe' });
    }
    return handleControllerError(res, error, 'Error al crear cuenta de módulo:');
  }
};

const getCuentaModulo = async (executor, id) => {
  const cuenta = await usuariosRepository.findUsuarioSummaryById(id, executor);
  if (!cuenta?.es_cuenta_compartida) {
    throw createHttpError(404, 'Cuenta de módulo no encontrada');
  }
  return cuenta;
};

const getCuentasModulo = async (req, res) => {
  try {
    const result = await usuariosRepository.findUsuarios({
      filters: { cuentaCompartida: true },
      pagination: { page: 1, pageSize: 100, offset: 0 },
    });
    const data = result.rows.map(({ total_count: _totalCount, ...cuenta }) => cuenta);
    res.json({ success: true, data });
  } catch (error) {
    return handleControllerError(res, error, 'Error al obtener cuentas de módulo:');
  }
};

const updateCuentaModulo = async (req, res) => {
  try {
    const id = parsePositiveInteger(req.params.id, 'El id de cuenta es inválido');
    const { activo, accesos } = req.body;
    if (accesos) {
      assertAccesosPermitidos(req, accesos);
    }
    if (Number(req.user?.id) === id && activo === false) {
      throw createHttpError(400, 'No puedes desactivar tu propio usuario');
    }

    let updated;
    await db.transaction(async (client) => {
      const current = await getCuentaModulo(client, id);
      const result = await client.query(
        `UPDATE usuarios
         SET activo = COALESCE($1, activo),
             accesos_cuenta = COALESCE($2::jsonb, accesos_cuenta)
         WHERE id = $3
         RETURNING id, usuario, nombre, apellido, tipo_usuario, es_cuenta_compartida, accesos_cuenta, primer_login, activo`,
        [activo ?? null, accesos ? JSON.stringify(accesos) : null, id]
      );
      updated = result.rows[0];
      await logAudit(client, {
        tabla: 'usuarios',
        operacion: 'UPDATE',
        registro_id: String(id),
        datos_anteriores: current,
        datos_nuevos: updated,
        ...auditFromReq(req),
      });
    });

    clearActiveCache(id);
    res.json({ success: true, message: 'Cuenta de módulo actualizada', data: updated });
  } catch (error) {
    return handleControllerError(res, error, 'Error al actualizar cuenta de módulo:');
  }
};

const reenviarInvitacionCuentaModulo = async (req, res) => {
  try {
    const id = parsePositiveInteger(req.params.id, 'El id de cuenta es inválido');
    await getCuentaModulo(db, id);
    return reenviarInvitacion(req, res);
  } catch (error) {
    return handleControllerError(res, error, 'Error al reenviar invitación:');
  }
};

const buildUpdateFields = (body, currentUserId, targetId) => {
  const updates = [];
  const values = [];

  const tipoUsuario =
    typeof body?.tipo_usuario === 'string' ? body.tipo_usuario.trim().toLowerCase() : null;
  const nombre = typeof body?.nombre === 'string' ? body.nombre.trim() : null;
  const apellido = typeof body?.apellido === 'string' ? body.apellido.trim() : null;
  const { activo } = body ?? {};
  const hasColaboradorId = Object.prototype.hasOwnProperty.call(body ?? {}, 'colaborador_id');
  const colaboradorId = hasColaboradorId ? body.colaborador_id : undefined;

  if (tipoUsuario) {
    if (!ALLOWED_TYPES.has(tipoUsuario)) {
      throw createHttpError(400, 'Tipo de usuario inválido');
    }
    updates.push(`tipo_usuario = $${values.length + 1}`);
    values.push(tipoUsuario);
  }
  if (nombre) {
    updates.push(`nombre = $${values.length + 1}`);
    values.push(nombre);
  }
  if (apellido) {
    updates.push(`apellido = $${values.length + 1}`);
    values.push(apellido);
  }

  if (typeof activo === 'boolean') {
    if (Number(currentUserId) === targetId && !activo) {
      throw createHttpError(400, 'No puedes desactivar tu propio usuario');
    }
    updates.push(`activo = $${values.length + 1}`);
    values.push(activo);
  }
  if (hasColaboradorId) {
    if (colaboradorId === null || colaboradorId === undefined) {
      throw createHttpError(400, 'El colaborador es requerido');
    }
    updates.push(`colaborador_id = $${values.length + 1}`);
    values.push(colaboradorId);
  }

  return { updates, values, tipoUsuario, activo, colaboradorId, hasColaboradorId };
};

const assertGerenteNotLastActive = async (currentUser, nextTipo, nextActivo) => {
  if (currentUser.tipo_usuario !== ROLE_GERENTE) {
    return;
  }
  if (nextActivo && nextTipo === ROLE_GERENTE) {
    return;
  }
  const count = await getActiveGerentesCount();
  if (count <= 1) {
    throw createHttpError(400, 'Debe existir al menos un gerente activo en el sistema');
  }
};

const updateUsuario = async (req, res) => {
  try {
    const id = parsePositiveInteger(req.params.id, 'El id de usuario es inválido');

    const currentUser = await getUsuarioSummaryById(id);
    if (!currentUser) {
      throw createHttpError(404, 'Usuario no encontrado');
    }
    if (currentUser.tipo_usuario === 'cliente') {
      throw createHttpError(400, 'El acceso de un cliente se administra desde Clientes');
    }

    const { updates, values, tipoUsuario, activo, colaboradorId, hasColaboradorId } =
      buildUpdateFields(req.body, req.user?.id, id);
    if (currentUser.es_cuenta_compartida && (hasColaboradorId || tipoUsuario)) {
      throw createHttpError(
        400,
        'Una cuenta de módulo no puede cambiar de rol ni vincularse a un colaborador'
      );
    }
    assertCanManageRole(req, currentUser.tipo_usuario);
    if (tipoUsuario) {
      assertCanManageRole(req, tipoUsuario);
    }
    const hasAssignments = Object.prototype.hasOwnProperty.call(req.body || {}, 'ubicacion_ids');
    const ubicacionIds = req.body?.ubicacion_ids || [];
    if (hasAssignments) {
      assertCanManageAssignments(req);
    }

    if (updates.length === 0 && !hasAssignments) {
      return res.status(400).json({ success: false, message: 'No hay campos para actualizar' });
    }

    if (
      currentUser.colaborador_id === null &&
      !hasColaboradorId &&
      !currentUser.es_cuenta_compartida
    ) {
      throw createHttpError(400, 'El colaborador es requerido para editar este usuario');
    }

    const nextTipo = tipoUsuario || currentUser.tipo_usuario;
    const nextActivo = typeof activo === 'boolean' ? activo : currentUser.activo;
    if (currentUser.tipo_usuario === ROLE_GUARDIA && nextTipo !== ROLE_GUARDIA) {
      assertCanManageAssignments(req);
    }
    await assertGerenteNotLastActive(currentUser, nextTipo, nextActivo);

    let updatedUsuario;
    await db.transaction(async (client) => {
      if (hasColaboradorId && colaboradorId !== currentUser.colaborador_id) {
        await assertEligibleColaborador(client, colaboradorId, id);
      }
      let result;
      if (updates.length > 0) {
        values.push(id);
        result = await client.query(
          `UPDATE usuarios SET ${updates.join(', ')}
           WHERE id = $${values.length}
           RETURNING id, usuario, nombre, apellido, tipo_usuario, colaborador_id, primer_login, activo`,
          values
        );
      } else {
        result = await client.query(
          `SELECT id, usuario, nombre, apellido, tipo_usuario, colaborador_id, primer_login, activo
           FROM usuarios WHERE id = $1`,
          [id]
        );
      }
      updatedUsuario = result.rows[0];
      if (hasAssignments || nextTipo !== ROLE_GUARDIA) {
        updatedUsuario.ubicacion_ids = await replaceAssignments(
          client,
          id,
          nextTipo,
          hasAssignments ? ubicacionIds : [],
          req.user?.id
        );
      }
      await logAudit(client, {
        tabla: 'usuarios',
        operacion: 'UPDATE',
        registro_id: String(id),
        datos_anteriores: currentUser,
        datos_nuevos: updatedUsuario,
        ...auditFromReq(req),
      });
    });

    clearActiveCache(id);
    res.json({ success: true, message: 'Usuario actualizado exitosamente', data: updatedUsuario });
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'usuarios_colaborador_id_key') {
      return res.status(409).json({ success: false, message: COLABORADOR_CONFLICT_MESSAGE });
    }
    return handleControllerError(res, error, 'Error al actualizar usuario:');
  }
};

const reenviarInvitacion = async (req, res) => {
  try {
    const id = parsePositiveInteger(req.params.id, 'El id de usuario es inválido');

    const user = await usuariosRepository.findUsuarioParaReenvio(id);
    if (!user) {
      throw createHttpError(404, 'Usuario no encontrado');
    }
    // Las cuentas de módulo ya se validaron como tales y no dependen de un rol gestionable.
    if (!user.es_cuenta_compartida) {
      assertCanManageRole(req, user.tipo_usuario);
    }
    if (!user.primer_login) {
      throw createHttpError(400, 'Este usuario ya completó su primer acceso');
    }

    const tempPassword = generateTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    const result = await usuariosRepository.updatePasswordReenvio(id, passwordHash);

    await logAudit(db, {
      tabla: 'usuarios',
      operacion: 'UPDATE',
      registro_id: String(id),
      datos_anteriores: user,
      datos_nuevos: { ...result.rows[0], invitacion_reenviada: true },
      ...auditFromReq(req),
    });

    res.json({
      success: true,
      message: 'Invitación regenerada exitosamente',
      data: { ...result.rows[0], temp_password: tempPassword },
    });
  } catch (error) {
    return handleControllerError(res, error, 'Error al reenviar invitación:');
  }
};

// Restablece la contraseña de cualquier usuario interno (no clientes): genera una temporal,
// fuerza cambio en el siguiente login e invalida sus sesiones activas.
const restablecerPassword = async (req, res) => {
  try {
    const id = parsePositiveInteger(req.params.id, 'El id de usuario es inválido');

    const user = await usuariosRepository.findUsuarioParaReenvio(id);
    if (!user) {
      throw createHttpError(404, 'Usuario no encontrado');
    }
    if (user.tipo_usuario === 'cliente') {
      throw createHttpError(400, 'El acceso de un cliente se administra desde Clientes');
    }
    if (!user.es_cuenta_compartida) {
      assertCanManageRole(req, user.tipo_usuario);
    }

    const tempPassword = generateTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    const result = await usuariosRepository.updatePasswordReenvio(id, passwordHash);

    await logAudit(db, {
      tabla: 'usuarios',
      operacion: 'UPDATE',
      registro_id: String(id),
      datos_anteriores: user,
      datos_nuevos: { ...result.rows[0], contrasena_restablecida: true },
      ...auditFromReq(req),
    });

    clearActiveCache(id);
    res.json({
      success: true,
      message: 'Contraseña restablecida exitosamente',
      data: { ...result.rows[0], temp_password: tempPassword },
    });
  } catch (error) {
    return handleControllerError(res, error, 'Error al restablecer contraseña:');
  }
};

const deleteUsuario = async (req, res) => {
  try {
    const id = parsePositiveInteger(req.params.id, 'El id de usuario es inválido');

    if (Number(req.user?.id) === id) {
      throw createHttpError(400, 'No puedes eliminar tu propio usuario');
    }

    let userToDelete = null;
    await db.transaction(async (client) => {
      const current = await client.query(
        'SELECT id, tipo_usuario, activo FROM usuarios WHERE id = $1 FOR UPDATE',
        [id]
      );
      userToDelete = current.rows[0] || null;
      if (!userToDelete) {
        throw createHttpError(404, 'Usuario no encontrado');
      }

      if (userToDelete.tipo_usuario === ROLE_GERENTE && userToDelete.activo) {
        const activeGerentes = await client.query(
          `SELECT id
          FROM usuarios
          WHERE tipo_usuario = $1
            AND activo = TRUE
          FOR UPDATE`,
          [ROLE_GERENTE]
        );

        if (activeGerentes.rowCount <= 1) {
          throw createHttpError(400, 'Debe existir al menos un gerente activo en el sistema');
        }
      }

      await assertUsuarioWithoutActivity(client, id);

      const result = await client.query('DELETE FROM usuarios WHERE id = $1 RETURNING id', [id]);
      if (result.rowCount === 0) {
        throw createHttpError(404, 'Usuario no encontrado');
      }

      await logAudit(client, {
        tabla: 'usuarios',
        operacion: 'DELETE',
        registro_id: String(id),
        datos_anteriores: userToDelete,
        ...auditFromReq(req),
      });
    });

    clearActiveCache(id);
    res.json({ success: true, message: 'Usuario eliminado exitosamente' });
  } catch (error) {
    if (error.code === '23503') {
      const fkError = createHttpError(
        409,
        'El usuario tiene actividad registrada y no puede eliminarse. Desactívalo para conservar el historial.'
      );
      fkError.appCode = 'USER_HAS_ACTIVITY';
      fkError.code = 'USER_HAS_ACTIVITY';
      return handleControllerError(res, fkError, 'Error al eliminar usuario:');
    }
    return handleControllerError(res, error, 'Error al eliminar usuario:');
  }
};

module.exports = {
  getUsuarios,
  getColaboradoresElegibles,
  getUbicacionesAsignables,
  createUsuario,
  getCatalogoCuentasModulo,
  createCuentaModulo,
  getCuentasModulo,
  updateCuentaModulo,
  reenviarInvitacionCuentaModulo,
  updateUsuario,
  reenviarInvitacion,
  restablecerPassword,
  deleteUsuario,
};
