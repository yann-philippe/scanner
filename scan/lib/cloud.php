<?php
/**
 * FLOWIM Scan - Dropbox & Google Drive (OAuth2 code flow côté serveur, refresh tokens chiffrés)
 */
declare(strict_types=1);

if (!defined('FLOWIM_SCAN')) { http_response_code(403); exit; }

const PROVIDERS = ['dropbox', 'gdrive'];

function http_req(string $method, string $url, array $headers = [], $body = null, int $timeout = 120): array
{
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_CUSTOMREQUEST  => $method,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER     => $headers,
        CURLOPT_TIMEOUT        => $timeout,
        CURLOPT_CONNECTTIMEOUT => 15,
        CURLOPT_SSL_VERIFYPEER => true,
        CURLOPT_SSL_VERIFYHOST => 2,
        CURLOPT_PROTOCOLS      => CURLPROTO_HTTPS,
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_USERAGENT      => APP_NAME . '/' . APP_VERSION,
    ]);
    if ($body !== null || $method === 'POST') curl_setopt($ch, CURLOPT_POSTFIELDS, $body ?? '');
    $resp = curl_exec($ch);
    $code = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    $err  = curl_error($ch);
    curl_close($ch);
    $json = is_string($resp) ? json_decode($resp, true) : null;
    return ['code' => $code, 'body' => is_string($resp) ? $resp : '', 'json' => is_array($json) ? $json : null, 'err' => $err];
}

function provider_configured(string $p): bool
{
    if ($p === 'dropbox') return cfg('dropbox')['app_key'] !== '' && cfg('dropbox')['app_secret'] !== '';
    if ($p === 'gdrive')  return cfg('gdrive')['client_id'] !== '' && cfg('gdrive')['client_secret'] !== '';
    return false;
}

function oauth_redirect_uri(): string
{
    return cfg('base_url') . '/oauth.php';
}

function oauth_authorize_url(string $p, string $state): string
{
    if ($p === 'dropbox') {
        return 'https://www.dropbox.com/oauth2/authorize?' . http_build_query([
            'client_id'         => cfg('dropbox')['app_key'],
            'response_type'     => 'code',
            'token_access_type' => 'offline',
            'redirect_uri'      => oauth_redirect_uri(),
            'state'             => $state,
            'force_reapprove'   => 'false',
        ]);
    }
    return 'https://accounts.google.com/o/oauth2/v2/auth?' . http_build_query([
        'client_id'     => cfg('gdrive')['client_id'],
        'redirect_uri'  => oauth_redirect_uri(),
        'response_type' => 'code',
        'scope'         => 'https://www.googleapis.com/auth/drive.file',
        'access_type'   => 'offline',
        'prompt'        => 'consent',
        'state'         => $state,
    ]);
}

function oauth_token_endpoint(string $p): string
{
    return $p === 'dropbox' ? 'https://api.dropboxapi.com/oauth2/token' : 'https://oauth2.googleapis.com/token';
}

function oauth_client(string $p): array
{
    return $p === 'dropbox'
        ? [cfg('dropbox')['app_key'], cfg('dropbox')['app_secret']]
        : [cfg('gdrive')['client_id'], cfg('gdrive')['client_secret']];
}

/** Échange le code d'autorisation contre des jetons et les stocke (chiffrés). */
function oauth_exchange(string $p, string $code): array
{
    [$id, $secret] = oauth_client($p);
    $r = http_req('POST', oauth_token_endpoint($p), ['Content-Type: application/x-www-form-urlencoded'], http_build_query([
        'code'          => $code,
        'grant_type'    => 'authorization_code',
        'redirect_uri'  => oauth_redirect_uri(),
        'client_id'     => $id,
        'client_secret' => $secret,
    ]), 30);
    $j = $r['json'];
    if ($r['code'] !== 200 || empty($j['access_token'])) {
        return ['ok' => false, 'error' => 'Échange OAuth refusé (' . $r['code'] . ') ' . ($j['error_description'] ?? $j['error'] ?? $r['err'])];
    }
    if (empty($j['refresh_token'])) {
        return ['ok' => false, 'error' => 'Aucun refresh token reçu. Révoquez l\'accès de l\'application dans votre compte puis reconnectez.'];
    }
    tokens_set($p, [
        'refresh_token' => $j['refresh_token'],
        'access_token'  => $j['access_token'],
        'expires_at'    => time() + (int)($j['expires_in'] ?? 3600) - 60,
        'connected_at'  => time(),
        'folder_id'     => null,
    ]);
    return ['ok' => true];
}

/** Retourne un access token valide (rafraîchi si besoin) ou null. */
function access_token(string $p): ?string
{
    $t = tokens_get($p);
    if (empty($t['refresh_token'])) return null;
    if (!empty($t['access_token']) && (int)$t['expires_at'] > time()) return $t['access_token'];
    [$id, $secret] = oauth_client($p);
    $r = http_req('POST', oauth_token_endpoint($p), ['Content-Type: application/x-www-form-urlencoded'], http_build_query([
        'grant_type'    => 'refresh_token',
        'refresh_token' => $t['refresh_token'],
        'client_id'     => $id,
        'client_secret' => $secret,
    ]), 30);
    if ($r['code'] !== 200 || empty($r['json']['access_token'])) {
        if (in_array(($r['json']['error'] ?? ''), ['invalid_grant', 'invalid_client'], true)) {
            $t['broken'] = true;
            tokens_set($p, $t);
        }
        return null;
    }
    $t['access_token'] = $r['json']['access_token'];
    $t['expires_at'] = time() + (int)($r['json']['expires_in'] ?? 3600) - 60;
    unset($t['broken']);
    tokens_set($p, $t);
    return $t['access_token'];
}

function provider_status(string $p): array
{
    $t = tokens_get($p);
    return [
        'configured' => provider_configured($p),
        'connected'  => !empty($t['refresh_token']) && empty($t['broken']),
        'broken'     => !empty($t['broken']),
        'since'      => isset($t['connected_at']) ? date('c', (int)$t['connected_at']) : null,
    ];
}

function provider_disconnect(string $p): void
{
    $t = tokens_get($p);
    if (!empty($t['refresh_token'])) {
        if ($p === 'gdrive') {
            http_req('POST', 'https://oauth2.googleapis.com/revoke', ['Content-Type: application/x-www-form-urlencoded'], http_build_query(['token' => $t['refresh_token']]), 15);
        } else {
            $at = access_token($p);
            if ($at) http_req('POST', 'https://api.dropboxapi.com/2/auth/token/revoke', ['Authorization: Bearer ' . $at], null, 15);
        }
    }
    tokens_set($p, null);
}

/* ------------------------------------------------------------------ push */

function push_doc(string $p, string $plainPath, string $filename): array
{
    if (!provider_configured($p)) return ['ok' => false, 'error' => 'Non configuré'];
    $at = access_token($p);
    if (!$at) return ['ok' => false, 'error' => 'Non connecté ou autorisation expirée'];
    @set_time_limit(300);
    return $p === 'dropbox' ? dropbox_upload($at, $plainPath, $filename) : gdrive_upload($at, $plainPath, $filename);
}

function dropbox_upload(string $at, string $file, string $filename): array
{
    $size = filesize($file);
    if ($size === false || $size > 150 * 1048576) return ['ok' => false, 'error' => 'Fichier trop gros pour l\'envoi direct Dropbox'];
    $folder = trim((string)cfg('dropbox')['folder'], '/');
    $path = '/' . ($folder !== '' ? $folder . '/' : '') . $filename;
    // Dropbox-API-Arg doit être en ASCII : json_encode échappe l'unicode par défaut
    $arg = json_encode(['path' => $path, 'mode' => 'add', 'autorename' => true, 'mute' => false]);
    $r = http_req('POST', 'https://content.dropboxapi.com/2/files/upload', [
        'Authorization: Bearer ' . $at,
        'Content-Type: application/octet-stream',
        'Dropbox-API-Arg: ' . $arg,
    ], file_get_contents($file), 300);
    if ($r['code'] === 200 && !empty($r['json']['path_display'])) {
        return ['ok' => true, 'ref' => $r['json']['path_display'], 'at' => time()];
    }
    return ['ok' => false, 'error' => 'Dropbox ' . $r['code'] . ' ' . substr((string)($r['json']['error_summary'] ?? $r['err'] ?: $r['body']), 0, 200), 'at' => time()];
}

function gdrive_folder_id(string $at): ?string
{
    $t = tokens_get('gdrive');
    $name = trim((string)cfg('gdrive')['folder_name']);
    if ($name === '') return null;
    if (!empty($t['folder_id'])) {
        $r = http_req('GET', 'https://www.googleapis.com/drive/v3/files/' . rawurlencode($t['folder_id']) . '?fields=id,trashed', ['Authorization: Bearer ' . $at], null, 20);
        if ($r['code'] === 200 && empty($r['json']['trashed'])) return $t['folder_id'];
    }
    $r = http_req('POST', 'https://www.googleapis.com/drive/v3/files?fields=id', [
        'Authorization: Bearer ' . $at,
        'Content-Type: application/json; charset=UTF-8',
    ], json_encode(['name' => $name, 'mimeType' => 'application/vnd.google-apps.folder']), 20);
    if ($r['code'] !== 200 || empty($r['json']['id'])) return null;
    $t = tokens_get('gdrive');
    $t['folder_id'] = $r['json']['id'];
    tokens_set('gdrive', $t);
    return $r['json']['id'];
}

function gdrive_upload(string $at, string $file, string $filename): array
{
    $meta = ['name' => $filename, 'mimeType' => 'application/pdf'];
    $folder = gdrive_folder_id($at);
    if ($folder) $meta['parents'] = [$folder];
    $boundary = 'fscan' . bin2hex(random_bytes(12));
    $body = "--$boundary\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" . json_encode($meta, JSON_UNESCAPED_UNICODE)
        . "\r\n--$boundary\r\nContent-Type: application/pdf\r\n\r\n" . file_get_contents($file) . "\r\n--$boundary--";
    $r = http_req('POST', 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink', [
        'Authorization: Bearer ' . $at,
        'Content-Type: multipart/related; boundary=' . $boundary,
    ], $body, 300);
    if ($r['code'] === 200 && !empty($r['json']['id'])) {
        return ['ok' => true, 'ref' => $r['json']['id'], 'link' => $r['json']['webViewLink'] ?? null, 'at' => time()];
    }
    $msg = $r['json']['error']['message'] ?? $r['err'] ?: substr($r['body'], 0, 200);
    return ['ok' => false, 'error' => 'Drive ' . $r['code'] . ' ' . $msg, 'at' => time()];
}
