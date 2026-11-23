import { signIn } from './api.js';
import { h, replace } from './dom.js';
import { language, t } from './i18n.js';

/** Signing in sends a secret; over plain HTTP to another machine it would travel in the clear. */
function insecure() {
  return location.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && !location.hostname.endsWith('.localhost');
}

export function loginView({ info, onSignedIn, toggleLanguage }) {
  let mode = 'token';
  const failure = h('p', { class: 'form-error', role: 'alert' });
  const secret = h('input', { type: 'password', id: 'secret', autocomplete: 'off', spellcheck: 'false', required: true });
  const label = h('label', { for: 'secret' });
  const hint = h('p', { class: 'hint' });
  const submit = h('button', { type: 'submit', class: 'primary' }, t('login.submit'));
  const tabs = h('div', { class: 'tabs', role: 'tablist' });

  const show = () => {
    replace(
      tabs,
      ['token', ...(info.adminLogin ? ['password'] : [])].map((name) =>
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            class: name === mode ? 'active' : null,
            'aria-selected': String(name === mode),
            onclick: () => {
              mode = name;
              secret.value = '';
              failure.textContent = '';
              show();
            },
          },
          t(`login.tab.${name}`),
        ),
      ),
    );
    label.textContent = t(`login.label.${mode}`);
    hint.textContent = t(`login.hint.${mode}`);
    secret.setAttribute('autocomplete', mode === 'password' ? 'current-password' : 'off');
  };
  show();

  const form = h(
    'form',
    {
      class: 'login',
      onsubmit: async (event) => {
        event.preventDefault();
        failure.textContent = '';
        submit.disabled = true;
        // Read once and dropped: the page keeps neither the token nor the password.
        const value = secret.value.trim();
        secret.value = '';
        try {
          await signIn(mode === 'token' ? { token: value } : { password: value });
          onSignedIn();
        } catch (error) {
          failure.textContent = error.code === 'unauthenticated' ? t(`login.failed.${mode}`) : error.message;
          submit.disabled = false;
          secret.focus();
        }
      },
    },
    h('h1', null, 'LLMWiki'),
    h('p', { class: 'lede' }, t('login.lede')),
    insecure() ? h('div', { class: 'notice error' }, h('strong', null, t('login.insecure.title')), h('p', null, t('login.insecure.detail'))) : null,
    tabs,
    label,
    secret,
    hint,
    failure,
    submit,
    info.adminLogin ? null : h('p', { class: 'hint' }, t('login.noAdmin')),
  );
  return h(
    'main',
    { class: 'center' },
    form,
    h('p', { class: 'foot' }, h('button', { class: 'quiet', type: 'button', onclick: toggleLanguage }, language() === 'zh' ? 'English' : '中文'), ` · LLMWiki ${info.serverVersion}`),
  );
}
