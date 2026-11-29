(() => {
  const calculator = document.getElementById('calculadora');
  const sites = document.getElementById('cantidad-recintos');
  const supervisors = document.getElementById('cantidad-supervisores');
  const branding = document.getElementById('marca-blanca');
  const total = document.getElementById('tarifa-total');
  const detail = document.getElementById('tarifa-detalle');
  const taxes = document.getElementById('tarifa-impuestos');
  const buttons = calculator.querySelectorAll('[data-paso]');
  const unitPrice = Number(calculator.dataset.tarifa);
  const currency = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP' });

  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let totalAnimation;

  function update(animate = false) {
    for (const button of buttons) {
      const input = document.getElementById(button.getAttribute('aria-controls'));
      button.disabled = button.dataset.paso === '-1'
        ? input.valueAsNumber <= Number(input.min)
        : input.valueAsNumber >= Number(input.max);
    }
    const count = sites.valueAsNumber;
    const amount = (count + supervisors.valueAsNumber + Number(branding.checked)) * unitPrice;
    if (!sites.validity.valid || !supervisors.validity.valid || !Number.isSafeInteger(amount)) {
      total.value = '—';
      taxes.textContent = '';
      detail.textContent = 'Ingresa cantidades enteras válidas, con al menos un recinto.';
      return;
    }
    const previous = total.value;
    const vat = Math.round(amount * .19);
    total.value = currency.format(amount + vat);
    taxes.textContent = 'Neto ' + currency.format(amount) + ' · IVA ' + currency.format(vat);
    if (animate && previous !== total.value && !reduceMotion.matches && total.animate) {
      totalAnimation?.cancel();
      totalAnimation = total.animate(
        [{ opacity: .6, transform: 'translateY(3px)' }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 180, easing: 'cubic-bezier(.23, 1, .32, 1)' },
      );
    }
    const included = count === 1 ? '1 supervisor incluido' : count + ' supervisores incluidos';
    detail.textContent = count + (count === 1 ? ' recinto · ' : ' recintos · ') + included;
  }

  for (const button of buttons) {
    button.addEventListener('click', () => {
      const input = document.getElementById(button.getAttribute('aria-controls'));
      if (button.dataset.paso === '1') input.stepUp();
      else input.stepDown();
      update(true);
    });
  }
  calculator.addEventListener('input', () => update(true));
  update();
  calculator.hidden = false;
})();
