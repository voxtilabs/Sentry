(() => {
  const calculator = document.getElementById('calculadora');
  const sites = document.getElementById('cantidad-recintos');
  const supervisors = document.getElementById('cantidad-supervisores');
  const branding = document.getElementById('marca-blanca');
  const total = document.getElementById('tarifa-total');
  const detail = document.getElementById('tarifa-detalle');
  const buttons = calculator.querySelectorAll('[data-paso]');
  const unitPrice = Number(calculator.dataset.tarifa);
  const currency = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP' });

  function update() {
    for (const button of buttons) {
      const input = document.getElementById(button.getAttribute('aria-controls'));
      button.disabled = button.dataset.paso === '-1' && input.valueAsNumber <= Number(input.min);
    }
    const count = sites.valueAsNumber;
    const amount = (count + supervisors.valueAsNumber + Number(branding.checked)) * unitPrice;
    if (!sites.validity.valid || !supervisors.validity.valid || !Number.isSafeInteger(amount)) {
      total.value = '—';
      detail.textContent = 'Ingresa cantidades enteras válidas, con al menos un recinto.';
      return;
    }
    total.value = currency.format(amount);
    const included = count === 1 ? '1 supervisor incluido' : count + ' supervisores incluidos';
    detail.textContent = count + (count === 1 ? ' recinto · ' : ' recintos · ') + included;
  }

  for (const button of buttons) {
    button.addEventListener('click', () => {
      const input = document.getElementById(button.getAttribute('aria-controls'));
      if (button.dataset.paso === '1') input.stepUp();
      else input.stepDown();
      update();
    });
  }
  calculator.addEventListener('input', update);
  update();
  calculator.hidden = false;
})();
