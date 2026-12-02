/**
 * usuariosService.js — Servicio del módulo Usuarios del sistema
 *
 * Centraliza las llamadas HTTP al endpoint /api/usuarios.
 * Solo accesible por usuarios con rol 'gerente'.
 * Cada método retorna { success, data?, message? }.
 *
 *  - getUsuarios(params)        : GET  /usuarios
 *                                 Filtros: search, tipo_usuario, activo.
 *  - createUsuario(data)        : POST /usuarios
 *                                 Crea usuario con rol y contraseña inicial.
 *  - createCuentaModulo(data)   : POST /usuarios/cuentas-modulo
 *                                 Crea una cuenta monitorista sin colaborador (p. ej. "Módulo 1").
 *  - updateUsuario(id, data)    : PUT  /usuarios/:id
 *                                 Permite cambiar tipo_usuario y/o estado activo.
 *  - reenviarInvitacion(id)     : POST /usuarios/:id/invitacion
 *                                 Regenera contraseña temporal para usuarios pendientes.
 *  - deleteUsuario(id)          : DEL  /usuarios/:id
 */
import api from './api';
import { buildServiceFailure } from './serviceUtils';
import { normalizePagination } from '../utils/pagination';

const usuariosService = {
  getUsuarios: async (params = {}) => {
    try {
      const response = await api.get('/usuarios', { params });
      const data = response.data.data || [];
      return {
        success: response.data.success,
        data,
        pagination: normalizePagination(response.data.pagination, data.length),
      };
    } catch (error) {
      return buildServiceFailure(error, 'Error al obtener usuarios');
    }
  },

  getUsuarioByColaborador: async (colaboradorId) => {
    try {
      const response = await api.get('/usuarios', { params: { colaborador_id: colaboradorId } });
      const usuario = (response.data.data || [])[0] || null;
      return { success: response.data.success, data: usuario };
    } catch (error) {
      return buildServiceFailure(error, 'Error al obtener el usuario del colaborador');
    }
  },

  getColaboradoresElegibles: async (usuarioId = null) => {
    try {
      const params = usuarioId ? { usuario_id: usuarioId } : {};
      const response = await api.get('/usuarios/colaboradores-elegibles', { params });
      return { success: response.data.success, data: response.data.data || [] };
    } catch (error) {
      return buildServiceFailure(error, 'Error al obtener colaboradores elegibles');
    }
  },

  getUbicacionesAsignables: async () => {
    try {
      const response = await api.get('/usuarios/ubicaciones-asignables');
      return { success: response.data.success, data: response.data.data || [] };
    } catch (error) {
      return buildServiceFailure(error, 'Error al obtener ubicaciones asignables');
    }
  },

  createUsuario: async (data) => {
    try {
      const response = await api.post('/usuarios', data);
      return {
        success: response.data.success,
        message: response.data.message,
        data: response.data.data,
      };
    } catch (error) {
      return buildServiceFailure(error, 'Error al crear usuario');
    }
  },

  getCatalogoCuentasModulo: async () => {
    try {
      const response = await api.get('/usuarios/cuentas-modulo/catalogo');
      return { success: response.data.success, data: response.data.data?.modulos || [] };
    } catch (error) {
      return buildServiceFailure(error, 'Error al obtener los módulos disponibles');
    }
  },

  getCuentasModulo: async () => {
    try {
      const response = await api.get('/usuarios/cuentas-modulo');
      return { success: response.data.success, data: response.data.data || [] };
    } catch (error) {
      return buildServiceFailure(error, 'Error al obtener cuentas de módulo');
    }
  },

  updateCuentaModulo: async (id, data) => {
    try {
      const response = await api.put(`/usuarios/cuentas-modulo/${id}`, data);
      return {
        success: response.data.success,
        message: response.data.message,
        data: response.data.data,
      };
    } catch (error) {
      return buildServiceFailure(error, 'Error al actualizar cuenta de módulo');
    }
  },

  reenviarInvitacionCuentaModulo: async (id) => {
    try {
      const response = await api.post(`/usuarios/cuentas-modulo/${id}/invitacion`);
      return {
        success: response.data.success,
        message: response.data.message,
        data: response.data.data,
      };
    } catch (error) {
      return buildServiceFailure(error, 'Error al reenviar invitación');
    }
  },

  createCuentaModulo: async (data) => {
    try {
      const response = await api.post('/usuarios/cuentas-modulo', data);
      return {
        success: response.data.success,
        message: response.data.message,
        data: response.data.data,
      };
    } catch (error) {
      return buildServiceFailure(error, 'Error al crear cuenta de módulo');
    }
  },

  updateUsuario: async (id, data) => {
    try {
      const response = await api.put(`/usuarios/${id}`, data);
      return {
        success: response.data.success,
        message: response.data.message,
        data: response.data.data,
      };
    } catch (error) {
      return buildServiceFailure(error, 'Error al actualizar usuario');
    }
  },

  reenviarInvitacion: async (id) => {
    try {
      const response = await api.post(`/usuarios/${id}/invitacion`);
      return {
        success: response.data.success,
        message: response.data.message,
        data: response.data.data,
      };
    } catch (error) {
      return buildServiceFailure(error, 'Error al reenviar invitación');
    }
  },

  restablecerPassword: async (id) => {
    try {
      const response = await api.post(`/usuarios/${id}/restablecer-password`);
      return {
        success: response.data.success,
        message: response.data.message,
        data: response.data.data,
      };
    } catch (error) {
      return buildServiceFailure(error, 'Error al restablecer contraseña');
    }
  },

  deleteUsuario: async (id) => {
    try {
      const response = await api.delete(`/usuarios/${id}`);
      return { success: response.data.success, message: response.data.message };
    } catch (error) {
      return buildServiceFailure(error, 'Error al eliminar usuario');
    }
  },
};

export default usuariosService;
