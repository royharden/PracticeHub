export interface ServerWiring {
  readonly name: 'practicehub-server';
  readonly mode: 'synthetic-local';
}

export const serverWiring: ServerWiring = {
  name: 'practicehub-server',
  mode: 'synthetic-local',
};

export { createStaffHttp } from './http.js';
export {
  startLocalStaffApplication,
  startBoundLocalStaffApplication,
  staffAssets,
} from './local.js';
