import { useState } from 'react'
import type { Preferences, RemoteProfile, WorkspaceState } from '../shared/model.ts'
import { Button, Field, FolderPicker } from './components.tsx'
import { errorMessage } from './i18n.ts'
import type { Localize, Translate } from './i18n.ts'
import tmdbLogo from '../../assets/branding/tmdb-logo-dark.png'

interface Props {
    preferences: Preferences
    workspace: WorkspaceState
    change: (next?: Preferences) => Promise<void>
    loadInput: () => void
    localize: Localize
    t: Translate
}

const api = window.episort
const emptyRemote: RemoteProfile = { host: '', port: 22, username: '', root: '/', auth: 'password', keyFile: '' }

export function SettingsPane({ preferences, workspace, change, loadInput, localize: l, t }: Props) {
    const [profile, setProfile] = useState(preferences.remote ?? emptyRemote)
    const [secret, setSecret] = useState('')
    const [mode, setMode] = useState(preferences.workspace)
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState<unknown>(null)
    const [gateway, setGateway] = useState<unknown>(null)
    const [gatewayBusy, setGatewayBusy] = useState(false)
    const [browser, setBrowser] = useState(false)
    const patch = <Key extends keyof RemoteProfile>(key: Key, value: RemoteProfile[Key]) => setProfile(current => ({ ...current, [key]: value }))
    const act = async (action: () => Promise<void>) => {
        setBusy(true)
        setNotice(null)
        try { await action() } catch (error) { setNotice(error) } finally { setBusy(false) }
    }
    const remoteConnected = preferences.workspace === 'sftp' && workspace.connected
    return <div className="screen">
        <h1 className="section-heading">{t('settings.heading')}</h1>
        <section className="widget settings-section">
            <h2>{t('workspace.section.title')}</h2>
            <p className="muted">{t('workspace.section.description')}</p>
            <div className="actions">
                <Button aria-pressed={mode === 'local'} onClick={() => setMode('local')}>{l('Local folder', 'Dossier local')}</Button>
                <Button aria-pressed={mode === 'sftp'} onClick={() => setMode('sftp')}>{l('A folder on a server (SFTP)', 'Dossier sur un serveur (SFTP)')}</Button>
            </div>
            {mode === 'local' ? <div className="actions">
                <span className="mono">{preferences.localRoot ?? '—'}</span>
                <Button primary disabled={busy || workspace.connecting} onClick={() => void act(async () => change(await api.chooseLocal()))}>{l('Choose workspace', 'Choisir l’espace de travail')}</Button>
                <Button disabled={busy || !workspace.connected || preferences.workspace !== 'local'} onClick={loadInput}>{t('top.action.loadFolder')}</Button>
            </div> : <>
                <div className="field-row">
                    <Field label={l('Host', 'Hôte')}><input value={profile.host} onChange={event => patch('host', event.target.value)} /></Field>
                    <Field label={l('Port', 'Port')}><input type="number" min={1} max={65535} value={profile.port || ''} onChange={event => patch('port', Number(event.target.value))} /></Field>
                    <Field label={l('Username', 'Utilisateur')}><input value={profile.username} onChange={event => patch('username', event.target.value)} /></Field>
                </div>
                <div className="field-row">
                    <Field label={l('Authentication', 'Authentification')}>
                        <select value={profile.auth} onChange={event => patch('auth', event.target.value === 'key' ? 'key' : 'password')}>
                            <option value="password">{l('Password', 'Mot de passe')}</option><option value="key">{l('Private key', 'Clé privée')}</option>
                        </select>
                    </Field>
                    <Field label={profile.auth === 'key' ? l('Passphrase', 'Phrase secrète') : l('Password', 'Mot de passe')}>
                        <input type="password" autoComplete="off" value={secret} onChange={event => setSecret(event.target.value)} />
                    </Field>
                    <Field label={l('Server folder', 'Dossier du serveur')}><input value={profile.root} onChange={event => patch('root', event.target.value)} /></Field>
                </div>
                {profile.auth === 'key' && <div className="actions"><span className="mono">{profile.keyFile || '—'}</span>
                    <Button disabled={busy} onClick={() => void act(async () => { const key = await api.chooseKey(); if (key) patch('keyFile', key) })}>{l('Choose private key', 'Choisir la clé privée')}</Button></div>}
                <div className="actions">
                    <Button primary disabled={busy || workspace.connecting || !profile.host || !profile.username || !profile.port || (profile.auth === 'key' && !profile.keyFile)}
                        onClick={() => void act(async () => { await change(await api.connectRemote(profile, secret)); setSecret('') })}>{l('Connect', 'Connecter')}</Button>
                    <Button disabled={!remoteConnected || busy} onClick={() => setBrowser(true)}>{l('Browse server', 'Parcourir le serveur')}</Button>
                    <Button disabled={!remoteConnected || busy} onClick={loadInput}>{t('top.action.loadFolder')}</Button>
                    <Button disabled={!remoteConnected || busy} onClick={() => void act(async () => { await api.disconnectRemote(); await change() })}>{l('Disconnect', 'Déconnecter')}</Button>
                    <span className={remoteConnected ? 'success' : 'muted'}>{workspace.connecting ? l('Connecting…', 'Connexion…')
                        : remoteConnected ? l('Connected', 'Connecté') : l('Disconnected', 'Déconnecté')}</span>
                </div>
            </>}
            {notice !== null && <p className="error" role="alert">{errorMessage(notice, l)}</p>}
        </section>
        <section className="widget settings-section">
            <h2>{l('Appearance', 'Affichage')}</h2>
            <div className="field-row">
                <Field label={l('Language', 'Langue')}><select value={preferences.language} onChange={event => {
                    const language = event.target.value === 'fr' ? 'fr' : 'en'
                    void act(async () => change(await api.appearance(language, preferences.theme)))
                }}><option value="en">English</option><option value="fr">Français</option></select></Field>
                <Field label={l('Theme', 'Thème')}><select value={preferences.theme} onChange={event => {
                    const theme = event.target.value as Preferences['theme']
                    void act(async () => change(await api.appearance(preferences.language, theme)))
                }}>
                    <option value="system">{l('System', 'Système')}</option><option value="dark">{l('Dark', 'Sombre')}</option><option value="light">{l('Light', 'Clair')}</option>
                </select></Field>
            </div>
        </section>
        <section className="widget settings-section">
            <h2>TMDB</h2>
            <div className="actions"><Button disabled={gatewayBusy} onClick={() => {
                setGatewayBusy(true)
                void api.gateway().then(setGateway).catch(setGateway).finally(() => setGatewayBusy(false))
            }}>{l('Test connection', 'Tester la connexion')}</Button>
            <span role="status">{gatewayBusy ? l('Testing…', 'Vérification…') : gateway ? errorMessage(gateway, l) : '—'}</span></div>
            <div className="attribution"><img src={tmdbLogo} alt="The Movie Database" />
                <p className="muted">{l('This product uses the TMDB API but is not endorsed or certified by TMDB.', 'Ce produit utilise l’API de TMDB et ne bénéficie ni de son soutien ni de sa certification.')}</p>
            </div>
        </section>
        {browser && <FolderPicker initial={workspace.root ?? '/'} remote localize={l} load={api.remoteFolders} close={() => setBrowser(false)} confirm={async directory => {
            await change(await api.remoteRoot(directory)); patch('root', directory)
        }} />}
    </div>
}
