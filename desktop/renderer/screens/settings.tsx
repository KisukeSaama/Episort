import { useState } from 'react'
import { FolderOpen, KeyRound, Plug, Server, Unplug, Wifi } from 'lucide-react'
import type { RemoteProfile } from '../../shared/model.ts'
import { api } from '../api.ts'
import { errorCode, hostKeyFingerprint } from '../i18n/index.ts'
import * as actions from '../store/actions.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { Alert, Badge, Button, Field, PageHeader, Segmented, useEscape } from '../ui/primitives.tsx'
import { browseServer, FolderBrowser } from './folder-picker.tsx'
import { analysedFolder } from '../store/state.ts'
import tmdbLogo from '../../../assets/branding/tmdb-logo-dark.png'

const emptyRemote: RemoteProfile = { host: '', port: 22, username: '', root: '/', auth: 'password', keyFile: '' }

export default function Settings() {
    const locale = useLocale()
    const { t } = locale
    const preferences = useApp(state => state.preferences)
    const workspace = useApp(state => state.workspace)
    const workspaceError = useApp(state => state.workspaceError)
    const [profile, setProfile] = useState<RemoteProfile>(preferences?.remote ?? emptyRemote)
    const [secret, setSecret] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [browser, setBrowser] = useState(false)
    const [tmdb, setTmdb] = useState<{ status: 'idle' | 'testing' | 'ok' | 'error'; error?: unknown }>({ status: 'idle' })
    useEscape(!browser, () => actions.navigate('workflow'))
    if (!preferences) return null
    const patch = <Key extends keyof RemoteProfile>(key: Key, value: RemoteProfile[Key]) => setProfile(current => ({ ...current, [key]: value }))
    const act = async (action: () => Promise<void>) => {
        setBusy(true); setError(null)
        try { await action() } catch (cause) { if (errorCode(cause) !== 'SFTP_CONNECT_CANCELLED') setError(cause) } finally { setBusy(false) }
    }
    const remoteActive = preferences.workspace === 'sftp'
    const connected = remoteActive && workspace.connected
    const changed = JSON.stringify(profile) !== JSON.stringify(preferences.remote ?? emptyRemote) || secret !== ''
    const missing = !profile.host.trim() || !profile.username.trim() || !profile.port ? t('settings.sftp.required')
        : profile.auth === 'key' && !profile.keyFile ? t('settings.sftp.keyRequired') : null
    const connect = () => act(async () => {
        await actions.settingsChanged(await api.connectRemote(profile, secret))
        setSecret('')
        actions.toast(t('settings.connected.toast', { host: profile.host }))
    })
    const changedKey = workspace.hostKeyChanged
    const hostKey = changedKey !== null || errorCode(error) === 'SFTP_HOST_KEY_CHANGED' || errorCode(workspaceError) === 'SFTP_HOST_KEY_CHANGED'
    const fingerprint = changedKey?.fingerprint ?? hostKeyFingerprint(error) ?? hostKeyFingerprint(workspaceError) ?? null
    return <div className="page assistant settings">
        <PageHeader title={t('settings.title')} back={{ label: t('common.back'), onClick: () => actions.navigate('workflow') }} />
        <section className="settings-section" aria-labelledby="server-title">
            {/* Locally there is no folder to set: items are chosen on the Sort screen. Only a server is remembered here. */}
            <header className="card-header"><h2 id="server-title">{t('settings.server')}</h2><p className="meta">{t('settings.server.text')}</p></header>
            {error !== null && !hostKey && <Alert message={locale.error(error)} dismiss={() => setError(null)} dismissLabel={t('common.dismiss')} />}
            <form className="form-grid" onSubmit={event => { event.preventDefault(); if (!missing && !busy) void connect() }}>
                {preferences.remote && <div className="status-line">
                    <Server size={16} strokeWidth={1.5} aria-hidden="true" />
                    <span className="truncate">{preferences.remote ? `${preferences.remote.username}@${preferences.remote.host}` : '-'}</span>
                    <Badge tone={workspace.connecting ? 'neutral' : connected ? 'success' : 'neutral'}>
                        {workspace.connecting ? t('settings.sftp.connecting') : connected ? t('settings.sftp.connected') : t('settings.sftp.disconnected')}</Badge>
                </div>}
                {hostKey && <Alert tone="warning" dismissLabel={t('common.dismiss')} dismiss={() => setError(null)}
                    message={[t('settings.sftp.hostKey'), fingerprint ? t('settings.sftp.hostKey.fingerprint', { fingerprint }) : ''].filter(Boolean).join(' ')}
                    action={fingerprint ? <Button size="sm" disabled={busy} onClick={() => void act(async () => {
                        await actions.settingsChanged(await api.trustHostKey(fingerprint))
                        actions.toast(t('settings.connected.toast', { host: profile.host }))
                    })}>{t('settings.sftp.hostKey.trust')}</Button> : undefined} />}
                <div className="field-trio">
                    <Field label={t('settings.sftp.host')}><input value={profile.host} autoComplete="off" onChange={event => patch('host', event.target.value)} /></Field>
                    <Field label={t('settings.sftp.port')}><input inputMode="numeric" className="narrow" value={profile.port || ''}
                        onChange={event => { const value = Number(event.target.value.replace(/\D/gu, '')); patch('port', Math.min(65535, value)) }} /></Field>
                    <Field label={t('settings.sftp.user')}><input value={profile.username} autoComplete="off" onChange={event => patch('username', event.target.value)} /></Field>
                </div>
                <Segmented label={t('settings.sftp.auth')} value={profile.auth} onChange={value => patch('auth', value)} options={[
                    { value: 'password', label: t('settings.sftp.password') }, { value: 'key', label: t('settings.sftp.key') },
                ]} />
                {profile.auth === 'key' && <Field label={t('settings.sftp.keyFile')}>
                    <div className="path-field">
                        <KeyRound size={16} strokeWidth={1.5} aria-hidden="true" />
                        <span className="mono truncate">{profile.keyFile || '-'}</span>
                        <Button size="sm" disabled={busy} onClick={() => void act(async () => { const key = await api.chooseKey(); if (key) patch('keyFile', key) })}>{t('settings.sftp.chooseKey')}</Button>
                    </div>
                </Field>}
                <div className="field-pair">
                    <Field label={profile.auth === 'key' ? t('settings.sftp.passphrase') : t('settings.sftp.password')}
                        hint={preferences.remote ? t('settings.sftp.secret.saved') : undefined}>
                        <input type="password" autoComplete="off" value={secret} onChange={event => setSecret(event.target.value)} />
                    </Field>
                    <Field label={t('settings.sftp.root')} hint={t('settings.sftp.root.hint')}><input value={profile.root} onChange={event => patch('root', event.target.value)} /></Field>
                </div>
                <div className="button-row">
                    {workspace.connecting || busy ? <Button onClick={() => void api.cancelConnect().catch(() => {})}>{t('settings.sftp.cancel')}</Button> : null}
                    {(!connected || changed) && <Button type="submit" variant="primary" icon={Plug} disabled={busy || workspace.connecting || !!missing}>
                        {connected ? t('settings.sftp.reconnect') : t('settings.sftp.connect')}</Button>}
                    {missing && <span className="action-hint">{missing}</span>}
                    {connected && <Button icon={FolderOpen} disabled={busy} onClick={() => setBrowser(true)}>{t('settings.sftp.browse')}</Button>}
                    {connected && <Button variant="ghost" icon={Unplug} disabled={busy}
                        onClick={() => void actions.disconnectServer()}>{t('settings.sftp.disconnect')}</Button>}
                </div>
            </form>
        </section>
        <section className="settings-section">
            <header className="card-header"><h2>{t('settings.language')}</h2></header>
            <Segmented label={t('settings.language')} value={preferences.language} onChange={language => void actions.changeLanguage(language)} options={[
                { value: 'en', label: 'English' }, { value: 'fr', label: 'Français' },
            ]} />
        </section>
        <section className="settings-section">
            <header className="card-header"><h2>{t('settings.tmdb')}</h2></header>
            <div className="button-row">
                <Button icon={Wifi} disabled={tmdb.status === 'testing'} onClick={() => {
                    setTmdb({ status: 'testing' })
                    void api.gateway().then(() => setTmdb({ status: 'ok' })).catch(cause => setTmdb({ status: 'error', error: cause }))
                }}>{t('settings.tmdb.test')}</Button>
                <span role="status">{tmdb.status === 'testing' ? <Badge>{t('settings.tmdb.testing')}</Badge>
                    : tmdb.status === 'ok' ? <Badge tone="success">{t('settings.tmdb.ok')}</Badge>
                        : tmdb.status === 'error' ? <Badge tone="danger">{locale.error(tmdb.error)}</Badge> : null}</span>
            </div>
            <div className="attribution"><img src={tmdbLogo} alt="TMDB" height={16} /><p className="meta">{t('tmdb.attribution')}</p></div>
        </section>
        {browser && <FolderBrowser title={t('folders.serverRoot')} initial={workspace.startingFolder ?? analysedFolder(workspace) ?? '/'} root="/" rootLabel="/"
            load={browseServer} close={() => setBrowser(false)} confirmLabel={() => t('settings.sftp.useFolder')}
            confirm={async directory => { await actions.settingsChanged(await api.setStartingFolder(directory || '/')); patch('root', directory || '/') }} />}
    </div>
}
