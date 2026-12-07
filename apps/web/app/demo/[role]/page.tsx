import { notFound, redirect } from 'next/navigation';

const roles = new Set(['guardia', 'supervisor', 'admin', 'superadmin']);

export default async function DemoRole({ params }: { params: Promise<{ role: string }> }) {
  const { role } = await params;
  if (!roles.has(role)) notFound();

  // Los enlaces antiguos llevan al acceso real, donde se aplican los permisos de la cuenta.
  redirect(`/app/${role}`);
}
