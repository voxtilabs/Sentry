interface PermisoCamara { status: string; canAskAgain: boolean }
interface Camara {
  getCameraPermissionsAsync(): Promise<PermisoCamara>;
  requestCameraPermissionsAsync(): Promise<PermisoCamara>;
}

// Android can pause the Activity even for an already granted permission.
// Doing that just after a tag read lets TagViewer take the still-present tag.
let pendiente: Promise<PermisoCamara> | undefined;
export async function permisoCamara(camara: Camara, pedir: boolean): Promise<PermisoCamara> {
  const actual = await camara.getCameraPermissionsAsync();
  if (!pedir || actual.status === 'granted' || !actual.canAskAgain) return actual;
  pendiente ??= camara.requestCameraPermissionsAsync().finally(() => { pendiente = undefined; });
  return pendiente;
}
