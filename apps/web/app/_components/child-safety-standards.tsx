/** Mismo contenido público y dentro del diálogo de ayuda de la aplicación. */
export function ChildSafetyStandards({ embedded = false }: { embedded?: boolean } = {}) {
  const Title = embedded ? 'h3' : 'h1';
  const SectionHeading = embedded ? 'h4' : 'h2';
  return <article className="safety-standards">
    <Title>Estándares de seguridad infantil de SentryCore</Title>
    <p>VoxTi Labs · Aplicación SentryCore · com.voxtilabs.sentrycore</p>
    <p>Vigentes desde el 2 de noviembre de 2026.</p>
    <SectionHeading>Prohibición de explotación y abuso sexual infantil</SectionHeading>
    <p>SentryCore prohíbe expresamente la explotación y el abuso sexual infantil (EASI o CSAE),
      así como crear, subir, almacenar, solicitar o compartir material de abuso sexual infantil
      (CSAM). Esta prohibición incluye el acoso con fines sexuales, la captación de menores,
      la extorsión sexual y cualquier conducta que facilite su explotación.</p>
    <p>Estas normas se aplican a todas las personas que usan SentryCore y a todo contenido
      incorporado a la plataforma, incluidos fotografías, novedades y registros. SentryCore
      es una herramienta de operación empresarial para personal autorizado.</p>
    <SectionHeading>Cómo informar una preocupación</SectionHeading>
    <p>Usa <strong>Ayuda y reportes → Seguridad infantil</strong>, disponible en la pantalla
      de acceso y en los paneles de SentryCore. Puedes enviar el reporte dentro de la app,
      sin iniciar sesión y sin abrir otra aplicación. Al recibirse, se muestra un folio.</p>
    <p>Describe lo ocurrido y, si existe, indica la referencia del registro afectado.
      No adjuntes, copies ni reenvíes imágenes o material de abuso. El formulario admite
      únicamente texto; el correo de respuesta es opcional.</p>
    <SectionHeading>Revisión y medidas</SectionHeading>
    <p>El responsable de seguridad infantil revisa los reportes recibidos y coordina las
      medidas necesarias: investigar la referencia denunciada, retirar o restringir el acceso
      al contenido y suspender las cuentas implicadas cuando corresponda. El acceso a los
      reportes y a los antecedentes se limita a las personas autorizadas para atenderlos.</p>
    <p>Cuando se confirme material de abuso sexual infantil, VoxTi Labs lo comunicará a las
      autoridades competentes conforme a la legislación aplicable y colaborará con sus
      requerimientos. Los antecedentes se conservarán únicamente según las obligaciones
      legales y las necesidades de la investigación, evitando su difusión.</p>
    <SectionHeading>Responsable y contacto</SectionHeading>
    <p><strong>Bruno Urrea</strong>, responsable de seguridad infantil de SentryCore,
      VoxTi Labs. Correo: <strong>service@voxtilabs.cl</strong>.</p>
    <p>Este canal también recibe consultas sobre estas normas. No es un servicio de
      emergencias; ante un peligro inmediato contacta a los servicios de emergencia locales.</p>
  </article>;
}
