import RoleDashboard from '../../[role]/page';

/** Android conserva la ruta autorizada por el puente y los permisos de administrador. */
export default function AndroidAdminReferencePage() {
  return <RoleDashboard params={Promise.resolve({ role: 'admin' })}
    searchParams={Promise.resolve({ vista: 'ronda-patron' })} />;
}
