(() => {
  const api = 'https://sentrycore.voxtilabs.cl/api/public-trial';
  const dialog = document.getElementById('prueba-dialogo');
  const form = document.getElementById('prueba-formulario');
  const feedback = document.getElementById('prueba-estado');
  const quote = document.getElementById('prueba-cotizacion');
  const alternate = dialog.querySelector('.prueba-alternativa');
  const submit = form.querySelector('[type="submit"]');
  const currency = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP' });
  let widget;
  let loadingWidget;
  let token = '';
  let busy = false;
  let choice;

  function status(text, error = false) {
    feedback.textContent = text;
    feedback.dataset.error = String(error);
  }

  function reset() {
    token = '';
    submit.disabled = true;
    if (widget !== undefined) window.turnstile.reset(widget);
  }

  async function setup() {
    const response = await fetch(api + '/config', { credentials: 'omit', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error();
    const { siteKey } = await response.json();
    if (!siteKey) throw new Error();
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const timeout = setTimeout(() => {
        script.remove();
        reject(new Error());
      }, 10000);
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.onload = () => { clearTimeout(timeout); resolve(); };
      script.onerror = () => { clearTimeout(timeout); script.remove(); reject(new Error()); };
      document.head.append(script);
    });
    widget = window.turnstile.render('#prueba-turnstile', {
      sitekey: siteKey,
      action: 'commercial_trial',
      size: document.getElementById('prueba-turnstile').clientWidth < 300 ? 'compact' : 'flexible',
      language: 'es',
      callback(value) {
        token = value;
        submit.disabled = busy;
        if (!busy && !form.hidden && feedback.dataset.error !== 'true') status('');
      },
      'expired-callback': () => {
        reset();
        status('Vuelve a completar la verificación de seguridad.');
      },
      'error-callback': () => {
        token = '';
        submit.disabled = true;
        alternate.hidden = false;
        status('No se pudo cargar la verificación. Puedes reintentar o contactarnos.', true);
      },
    });
  }

  function readQuote(fromCalculator) {
    if (!fromCalculator) return { sites: 1, extraSupervisors: 0, whiteLabel: false };
    return {
      sites: document.getElementById('cantidad-recintos').valueAsNumber,
      extraSupervisors: document.getElementById('cantidad-supervisores').valueAsNumber,
      whiteLabel: document.getElementById('marca-blanca').checked,
    };
  }

  if ('IntersectionObserver' in window && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.dataset.revealed = '';
        observer.unobserve(entry.target);
      }
    }, { threshold: .18 });
    document.querySelectorAll('.tarifa-oferta, .tarifa-calculo, #como .encabezado, #capturas .encabezado').forEach(section => observer.observe(section));
  }

  for (const trigger of document.querySelectorAll('[data-trial-open]')) {
    trigger.addEventListener('click', async event => {
      if (!dialog.showModal) return;
      event.preventDefault();
      if (busy) { dialog.showModal(); return; }
      const fromCalculator = trigger.dataset.trialOpen === 'quote';
      if (fromCalculator && !document.getElementById('cantidad-recintos').reportValidity()) return;
      if (fromCalculator && !document.getElementById('cantidad-supervisores').reportValidity()) return;
      choice = readQuote(fromCalculator);
      const amount = 15000 * (choice.sites + choice.extraSupervisors + Number(choice.whiteLabel));
      quote.textContent = fromCalculator ? 'Cotización estimada: ' + currency.format(Math.round(amount * 1.19)) + ' CLP al mes con IVA' : '';
      form.hidden = false;
      alternate.hidden = true;
      status('');
      dialog.showModal();
      if (widget !== undefined) {
        reset();
        return;
      }
      status('Cargando verificación de seguridad…');
      try {
        loadingWidget ??= setup();
        await loadingWidget;
        if (!token && feedback.dataset.error !== 'true') status('Completa la verificación para enviar la solicitud.');
      } catch {
        loadingWidget = undefined;
        status('La solicitud en línea no está disponible en este momento.', true);
        alternate.hidden = false;
      }
    });
  }

  dialog.querySelector('.prueba-cerrar').addEventListener('click', () => dialog.close());
  alternate.addEventListener('click', () => dialog.close());
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!token || busy) return;
    busy = true;
    submit.disabled = true;
    status('Enviando solicitud…');
    const fields = new FormData(form);
    const body = Object.fromEntries(['givenName','familyName','company','email','website'].map(key => [key, fields.get(key)]));
    try {
      const response = await fetch(api, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, ...choice, turnstileToken: token }),
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(typeof error.message === 'string' ? error.message : 'No pudimos tramitar la solicitud.');
      }
      form.hidden = true;
      form.reset();
      status('Solicitud recibida. Revisa tu correo, incluida la carpeta de spam, para activar la prueba.');
    } catch (error) {
      status(error instanceof Error ? error.message : 'No pudimos tramitar la solicitud.', true);
    } finally {
      busy = false;
      if (form.hidden) token = '';
      else reset();
    }
  });
})();
