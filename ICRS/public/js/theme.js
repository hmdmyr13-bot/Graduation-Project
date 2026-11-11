// Light / dark colour theme. The choice is remembered per browser; until the user picks one, the system setting is
// followed. index.html sets <html data-theme> before the first paint so the page never flashes the wrong colours.
import { t } from './i18n.js';
import { icon, te } from './ui.js';

const STORAGE_KEY = 'icrs.theme';
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

function savedTheme() {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === 'dark' || v === 'light' ? v : null;
  } catch {
    return null;
  }
}

export const theme = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

// The button shows what a click switches to: a moon in the light theme, a sun in the dark one.
const buttonLabel = () => (theme() === 'dark' ? 'theme.light' : 'theme.dark');
const buttonIcon = () => icon(theme() === 'dark' ? 'sun' : 'moon');

export const themeButton = () =>
  `<button class="icon-btn" id="theme-btn" title="${te(buttonLabel())}" aria-label="${te(buttonLabel())}">${buttonIcon()}</button>`;

function apply(next) {
  document.documentElement.dataset.theme = next;
  const btn = document.getElementById('theme-btn');
  if (btn) {
    btn.title = t(buttonLabel());
    btn.setAttribute('aria-label', t(buttonLabel()));
    btn.innerHTML = buttonIcon();
  }
}

function toggle() {
  const next = theme() === 'dark' ? 'light' : 'dark';
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Private windows may block storage; the choice then lasts for this page only.
  }
  apply(next);
}

export function initTheme() {
  apply(savedTheme() ?? (systemDark.matches ? 'dark' : 'light'));
  systemDark.addEventListener('change', e => {
    if (!savedTheme()) apply(e.matches ? 'dark' : 'light');
  });
  // One listener for the button on every screen (login page and top bar are re-rendered often).
  document.addEventListener('click', e => {
    if (e.target.closest('#theme-btn')) toggle();
  });
}
