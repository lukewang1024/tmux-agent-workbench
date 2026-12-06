import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const choices = [
  ['blue', '#4169E1', 'brandBlue'],
  ['green', '#14836B', 'brandGreen'],
  ['amber', '#C47C19', 'brandAmber'],
  ['violet', '#7656C9', 'brandViolet'],
];

export function mountBrandingSettings(root, { api, t, canEdit }) {
  const section = root.querySelector('#app-branding-section');
  const name = root.querySelector('#brand-name');
  const color = root.querySelector('#brand-color');
  const profiles = root.querySelector('#brand-profiles');
  const preview = root.querySelector('#brand-preview-icon');
  const previewName = root.querySelector('#brand-preview-name');
  const status = root.querySelector('#brand-status');
  const save = root.querySelector('#brand-save');
  const profileButtons = new Map();
  let selected = 'blue';
  let busy = false;

  for (const [key, value, label] of choices) {
    const button = make('button', 'brand-profile');
    button.type = 'button';
    button.dataset.profile = key;
    button.setAttribute('aria-pressed', 'false');
    const swatch = make('span', 'brand-swatch');
    swatch.style.setProperty('--brand-swatch', value);
    button.append(swatch, make('span', '', t(label)));
    button.addEventListener('click', () => setSelection(key, value));
    profiles.append(button);
    profileButtons.set(key, button);
  }

  function setSelection(profile, value) {
    selected = profile;
    color.value = value;
    for (const [key, button] of profileButtons) button.setAttribute('aria-pressed', String(key === profile));
    paintPreview();
  }

  function paintPreview() {
    previewName.textContent = name.value.trim() || t('appName');
    const revision = color.value.slice(1).toLowerCase();
    preview.src = '/icon-192.png?brand=' + revision;
  }

  function applyInstalledAppearance(brand) {
    const revision = brand.color.slice(1).toLowerCase();
    document.title = brand.name;
    const appBrand = document.querySelector('#app-brand-name');
    const welcome = document.querySelector('#app-welcome-name');
    const welcomeIcon = document.querySelector('#app-welcome-icon');
    if (appBrand) appBrand.textContent = brand.name;
    if (welcome) welcome.textContent = brand.name;
    if (welcomeIcon) welcomeIcon.src = '/icon-192.png?brand=' + revision;
    for (const icon of document.querySelectorAll('link[rel="icon"]')) {
      icon.href = '/icon-192.png?brand=' + revision;
    }
    const manifest = document.querySelector('#app-manifest');
    if (manifest) manifest.href = '/manifest-' + document.documentElement.dataset.theme + '.webmanifest?brand=' + revision;
  }

  name.addEventListener('input', paintPreview);
  color.addEventListener('input', () => setSelection('custom', color.value));
  save.addEventListener('click', async () => {
    if (busy || !canEdit()) return;
    const appName = name.value.trim();
    if (!appName || appName.length > 60) {
      status.textContent = t('brandNameError');
      name.focus();
      return;
    }
    busy = true;
    save.disabled = true;
    status.textContent = '';
    try {
      const brand = await api('/api/branding', 'PUT', { name: appName, profile: selected, color: color.value });
      name.value = brand.name;
      setSelection(brand.profile, brand.color);
      applyInstalledAppearance(brand);
      status.textContent = t('brandSaved');
    } catch (error) {
      status.textContent = error.message || t('brandSaveError');
    } finally {
      busy = false;
      save.disabled = false;
    }
  });

  async function refresh() {
    section.hidden = !canEdit();
    if (section.hidden || busy) return;
    save.disabled = true;
    status.textContent = '';
    try {
      const brand = await api('/api/branding');
      name.value = brand.name;
      setSelection(brand.profile, brand.color);
      applyInstalledAppearance(brand);
    } catch (error) {
      status.textContent = error.message || t('brandSaveError');
    } finally {
      save.disabled = false;
    }
  }

  return { refresh };
}
