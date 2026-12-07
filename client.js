// Browser half of dsh-serve: a config card on the bundle's page in the Plugins
// panel, editing the served-folder path (and the probe base URL) through
// configForms — the same channel the built-in cards use, so a write lands as a
// profile-patch override and the Host picks it up on the next tool call
// (volatile fields, no row restart).
//
// Everything is guarded: without the settings service or the shared form
// primitives the card is simply absent — the Host tools keep working with the
// env/default resolution, exactly as before the client existed.
window.__ModuleLoader__.load({
	id: 'dsh-serve',
	factory(require) {
		const React = require('react');
		const h = React.createElement;
		const ID = 'dsh-serve';
		const NS = 'dshServe';
		const L10N = {
			en: {
				'config.title': 'dsh-serve',
				'config.help': 'Absolute path of the folder where published symlinks live. The field starts at the server default ($DSH_STATIC_SERVE_DIR, else /srv/static-serve); clearing it restores that fallback. Saving applies immediately.',
				'config.rootLabel': 'Served folder',
				'config.rootInvalid': 'Enter an absolute path, for example /data/static-serve',
				'config.probeLabel': 'Probe base URL',
				'config.probeHelp': 'Base used by the HTTP probe after publishing (expect 401: served behind the gate). Empty disables probing.',
				'config.probeInvalid': 'Enter an http(s) URL, for example http://127.0.0.1:8080/static-serve/',
				overridden: 'Overridden',
				reset: 'Reset',
				save: 'Save',
				discard: 'Discard',
				saveFailed: 'Saving failed. Try again.',
			},
			it: {
				'config.title': 'dsh-serve',
				'config.help': 'Percorso assoluto della cartella dove finiscono i link pubblicati. Il campo parte dal default del server ($DSH_STATIC_SERVE_DIR, poi /srv/static-serve); svuotarlo ripristina quella catena di fallback. Il salvataggio ha effetto immediato.',
				'config.rootLabel': 'Cartella servita',
				'config.rootInvalid': 'Inserisci un percorso assoluto, per esempio /data/static-serve',
				'config.probeLabel': 'URL base del probe',
				'config.probeHelp': 'Base usata dal probe HTTP dopo la pubblicazione (atteso 401: servito dietro il gate). Vuoto disattiva il probe.',
				'config.probeInvalid': 'Inserisci un URL http(s), per esempio http://127.0.0.1:8080/static-serve/',
				overridden: 'Sovrascritto',
				reset: 'Reimposta',
				save: 'Salva',
				discard: 'Scarta',
				saveFailed: 'Salvataggio fallito. Riprova.',
			},
		};

		// Shared GUI primitives, same static module the shipped bundles import.
		// Internal and rename-prone across upgrades: every use is guarded, so a
		// missing primitive means no card, never a broken panel.
		let Prim = null;
		try {
			Prim = require('@deepseek-ai/dsh-client-ui-primitives');
		} catch (err) {
			Prim = null;
		}
		const SettingsValueField = (Prim && Prim.SettingsValueField) || null;
		const SettingsFormModel = (Prim && Prim.SettingsFormModel) || null;
		const RealButton = (Prim && Prim.Button) || null;

		/** Patch row id whose volatile config this card edits. */
		const CONFIG_ROW_ID = 'serve';

		const CSS = [
			'.dsr_cfg{display:flex;flex-direction:column;gap:10px}',
			'.dsr_cfgHelp{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
			'.dsr_cfgActions{display:flex;align-items:center;gap:8px}',
			'.dsr_cfgFailed{color:var(--dsw-alias-state-error-primary)}',
		].join('');

		/** Served-folder spec: absolute path, `~` prefix, or clear back to the chain. */
		const rootSpec = {
			field: 'root',
			format(value) {
				return value == null ? '' : String(value);
			},
			parse(text) {
				const trimmed = text.trim();
				if (!trimmed) return { kind: 'clear' };
				if (trimmed !== '~' && !trimmed.startsWith('~/') && trimmed.charAt(0) !== '/') return void 0;
				return { kind: 'set', value: trimmed };
			},
		};

		/** Probe-base spec: an http(s) URL, or clear to take the schema default. */
		const probeSpec = {
			field: 'checkBaseUrl',
			format(value) {
				return value == null ? '' : String(value);
			},
			parse(text) {
				const trimmed = text.trim();
				if (!trimmed) return { kind: 'clear' };
				if (!/^https?:\/\//i.test(trimmed)) return void 0;
				return { kind: 'set', value: trimmed };
			},
		};

		/** Store over the staged config form, rebuilt at each activation. */
		let cardStore = null;

		function ServeBundleConfig(props) {
			const t = props.t;
			const snap = React.useSyncExternalStore(cardStore.subscribe, cardStore.getSnapshot);
			const shell = snap.shell;
			const root = snap.root;
			const probe = snap.checkBaseUrl || { text: '', overridden: false, invalid: false };
			return h(
				'div',
				{ className: 'dsr_cfg' },
				h('style', null, CSS),
				h('p', { className: 'dsr_cfgHelp' }, t('config.help')),
				h(SettingsValueField, {
					id: 'plugin-config-serve-root',
					label: t('config.rootLabel'),
					overriddenLabel: t('overridden'),
					resetLabel: t('reset'),
					invalidLabel: t('config.rootInvalid'),
					text: root.text,
					overridden: root.overridden,
					invalid: root.invalid,
					disabled: !shell.writable || shell.saving,
					onEdit(text) {
						props.edit('root', text);
					},
					onReset() {
						props.resetField('root');
					},
				}),
				h('p', { className: 'dsr_cfgHelp' }, t('config.probeHelp')),
				h(SettingsValueField, {
					id: 'plugin-config-serve-probe',
					label: t('config.probeLabel'),
					overriddenLabel: t('overridden'),
					resetLabel: t('reset'),
					invalidLabel: t('config.probeInvalid'),
					text: probe.text,
					overridden: probe.overridden,
					invalid: probe.invalid,
					disabled: !shell.writable || shell.saving,
					onEdit(text) {
						props.edit('checkBaseUrl', text);
					},
					onReset() {
						props.resetField('checkBaseUrl');
					},
				}),
				shell.dirty
					? h(
							'div',
							{ className: 'dsr_cfgActions' },
							h(RealButton || 'button', { variant: 'primary', disabled: shell.saving || shell.invalid, onClick: props.save }, t('save')),
							h(RealButton || 'button', { variant: 'outline', disabled: shell.saving, onClick: props.discard }, t('discard')),
							shell.failed ? h('span', { className: 'dsr_cfgFailed' }, t('saveFailed')) : null,
						)
					: null,
			);
		}

		return {
			inject: ['slots', 'locale', 'configForms'],
			apply(ctx) {
				const t = ctx.locale.bind(NS);
				ctx.effect(function () {
					return ctx.locale.register(NS, L10N);
				}, 'dsh-serve: dictionaries');
				let configForms = null;
				try {
					configForms = ctx.configForms || null;
				} catch (err) {
					configForms = null;
				}
				if (!configForms || !SettingsFormModel || !SettingsValueField) return;
				const formModel = new SettingsFormModel(configForms.get(CONFIG_ROW_ID), [rootSpec, probeSpec]);
				cardStore = formModel.bind(function () {
					return { shell: formModel.shell(), root: formModel.field('root'), checkBaseUrl: formModel.field('checkBaseUrl') };
				});
				ctx.effect(function () {
					return function () {
						if (typeof formModel.dispose === 'function') formModel.dispose();
					};
				}, 'dsh-serve: config form subscription');
				if (typeof configForms.whileServed !== 'function') return;
				ctx.effect(function () {
					return configForms.whileServed([CONFIG_ROW_ID], function () {
						return ctx.slots.inject('plugins.bundle.config', function () {
							return ctx.slots.register(
								{
									name: 'plugins.bundle.config',
									key: ID,
									locale: NS,
									inject: function () {
										return formModel.actions();
									},
								},
								ServeBundleConfig,
							);
						});
					});
				}, 'dsh-serve: bundle config card');
			},
		};
	},
});
