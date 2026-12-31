// Run before the stylesheets so a saved preference applies on the first paint.
(() => {
  const key = 'biliAutoTrans.theme';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  let preference = 'system';
  let picker;

  function apply(value) {
    preference = value === 'light' || value === 'dark' ? value : 'system';
    const systemTheme = system.matches ? 'dark' : 'light';
    document.documentElement.dataset.theme = preference === 'system' ? systemTheme : preference;
    if (picker) picker.elements.theme.value = preference;
  }

  try {
    apply(localStorage.getItem(key));
  } catch {
    apply('system');
  }
  system.addEventListener('change', () => apply(preference));
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
  document.addEventListener('DOMContentLoaded', () => {
    picker = document.getElementById('themePicker');
    picker.elements.theme.value = preference;
    picker.addEventListener('change', () => {
      apply(picker.elements.theme.value);
      try {
        localStorage.setItem(key, preference);
      } catch {
        // Keep the selection for this tab when storage is disabled.
      }
    });
  });
})();
