<?php
/**
 * FLOWIM Scan - API JSON
 */
declare(strict_types=1);
define('FLOWIM_SCAN', 1);
require __DIR__ . '/lib/bootstrap.php';

require_https();
security_headers('json');

if (!app_configured()) json_error('Application non configurée', 503);

start_secure_session();

$action = (string)($_GET['action'] ?? '');
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if (!is_logged_in()) json_error('Non authentifié', 401);

// Toute requête qui modifie un état : POST + jeton CSRF + même origine
if ($method === 'POST') {
    $token = $_SERVER['HTTP_X_CSRF_TOKEN'] ?? ($_POST['csrf'] ?? null);
    if (!csrf_check($token)) json_error('Jeton CSRF invalide', 403);
    $site = $_SERVER['HTTP_SEC_FETCH_SITE'] ?? 'same-origin';
    if (!in_array($site, ['same-origin', 'none'], true)) json_error('Origine refusée', 403);
}

session_write_close(); // libère le verrou de session (requêtes longues)
maybe_purge();

function need_post(string $method): void
{
    if ($method !== 'POST') json_error('Méthode non autorisée', 405);
}

function public_entry(array $e): array
{
    return [
        'id'      => $e['id'],
        'title'   => $e['title'],
        'created' => date('c', (int)$e['created']),
        'size'    => (int)$e['size'],
        'pages'   => (int)$e['pages'],
        'ocr'     => !empty($e['ocr']),
        'enc'     => !empty($e['enc']),
        'dropbox' => $e['dropbox'] ?? null,
        'gdrive'  => $e['gdrive'] ?? null,
        'thumb'   => !empty($e['thumb']),
    ];
}

function get_entry(string $id): array
{
    if (!valid_doc_id($id)) json_error('Identifiant invalide', 400);
    $idx = idx_load();
    if (empty($idx[$id])) json_error('Document introuvable', 404);
    return $idx[$id];
}

/** Envoie un document vers un fournisseur et met à jour l'index. */
function push_entry(array $e, string $p, ?string $plainPath = null): array
{
    $cleanup = false;
    if ($plainPath === null) {
        [$plainPath, $cleanup] = doc_plain_path($e);
        if (!$plainPath) return ['ok' => false, 'error' => 'Fichier illisible sur le serveur', 'at' => time()];
    }
    try {
        $res = push_doc($p, $plainPath, $e['title'] . '.pdf');
    } finally {
        if ($cleanup) @unlink($plainPath);
    }
    idx_update(function (array $idx) use ($e, $p, $res) {
        if (isset($idx[$e['id']])) $idx[$e['id']][$p] = $res;
        return $idx;
    });
    audit('push_' . $p, ['id' => $e['id'], 'ok' => $res['ok'] ? 1 : 0]);
    return $res;
}

switch ($action) {

    case 'orientation_model':
        // Petit modèle PaddleOCR d'orientation (≈6,79 Mo). Il est téléchargé une seule fois
        // par le serveur, vérifié par SHA-256 puis servi en same-origin au navigateur.
        // Aucune image utilisateur n'est envoyée au fournisseur du modèle.
        @set_time_limit(180);
        $modelDir = data_dir('models');
        $modelPath = $modelDir . '/PP-LCNet_x1_0_doc_ori.onnx';
        $expectedSha = 'af9a0a4f317ff0709ce752067807f819cb15d883f8ecad89f28df1c6ee2d9c92';
        $valid = is_file($modelPath)
            && filesize($modelPath) >= 5000000 && filesize($modelPath) <= 9000000
            && hash_file('sha256', $modelPath) === $expectedSha;
        if (!$valid) {
            @unlink($modelPath);
            $tmp = $modelPath . '.tmp-' . bin2hex(random_bytes(4));
            $fh = @fopen($tmp, 'wb');
            if (!$fh) json_error('Cache du modèle non inscriptible', 500);
            $url = 'https://huggingface.co/PaddlePaddle/PP-LCNet_x1_0_doc_ori_onnx/resolve/main/inference.onnx?download=true';
            $ch = curl_init($url);
            $opts = [
                CURLOPT_FILE => $fh,
                CURLOPT_FOLLOWLOCATION => true,
                CURLOPT_MAXREDIRS => 8,
                CURLOPT_CONNECTTIMEOUT => 15,
                CURLOPT_TIMEOUT => 150,
                CURLOPT_SSL_VERIFYPEER => true,
                CURLOPT_SSL_VERIFYHOST => 2,
                CURLOPT_PROTOCOLS => CURLPROTO_HTTPS,
                CURLOPT_USERAGENT => APP_NAME . '/' . APP_VERSION,
                CURLOPT_FAILONERROR => true,
            ];
            if (defined('CURLOPT_REDIR_PROTOCOLS')) $opts[CURLOPT_REDIR_PROTOCOLS] = CURLPROTO_HTTPS;
            curl_setopt_array($ch, $opts);
            $ok = curl_exec($ch);
            $err = curl_error($ch);
            $code = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
            curl_close($ch);
            fclose($fh);
            $good = $ok && $code >= 200 && $code < 400
                && is_file($tmp) && filesize($tmp) >= 5000000 && filesize($tmp) <= 9000000
                && hash_file('sha256', $tmp) === $expectedSha;
            if (!$good) {
                @unlink($tmp);
                json_error('Téléchargement du modèle impossible' . ($err ? ' : ' . $err : ''), 502);
            }
            @chmod($tmp, 0600);
            if (!@rename($tmp, $modelPath)) { @unlink($tmp); json_error('Installation du modèle impossible', 500); }
        }
        header_remove('Content-Security-Policy');
        header_remove('Pragma');
        header('Content-Type: application/octet-stream');
        header('Content-Disposition: inline; filename="doc_orientation.onnx"');
        header('Cache-Control: private, max-age=2592000, immutable');
        header('Content-Length: ' . filesize($modelPath));
        readfile($modelPath);
        exit;

    case 'uvdoc_model':
        // v2.5.2 : poids du modèle UVDoc (aplatissement IA, ≈31,6 Mo, Apache-2.0). Téléchargés une
        // seule fois par le serveur, vérifiés par SHA-256 puis servis en same-origin au navigateur.
        // Aucune image utilisateur n'est envoyée au fournisseur du modèle.
        @set_time_limit(400);
        $modelDir = data_dir('models');
        $modelPath = $modelDir . '/UVDoc_grid.onnx.data';
        $expectedSha = '3a58a04944e59578200d7b0ed02ccb3ade934e9d88efa21454fbb8b53fa40f02';
        $minSize = 31000000; $maxSize = 32500000;
        $valid = is_file($modelPath)
            && filesize($modelPath) >= $minSize && filesize($modelPath) <= $maxSize
            && hash_file('sha256', $modelPath) === $expectedSha;
        if (!$valid) {
            @unlink($modelPath);
            $tmp = $modelPath . '.tmp-' . bin2hex(random_bytes(4));
            $fh = @fopen($tmp, 'wb');
            if (!$fh) json_error('Cache du modèle non inscriptible', 500);
            $url = 'https://huggingface.co/fredcallagan/uvdoc-grid-onnx/resolve/main/UVDoc_grid.onnx.data?download=true';
            $ch = curl_init($url);
            $opts = [
                CURLOPT_FILE => $fh,
                CURLOPT_FOLLOWLOCATION => true,
                CURLOPT_MAXREDIRS => 8,
                CURLOPT_CONNECTTIMEOUT => 15,
                CURLOPT_TIMEOUT => 360,
                CURLOPT_SSL_VERIFYPEER => true,
                CURLOPT_SSL_VERIFYHOST => 2,
                CURLOPT_PROTOCOLS => CURLPROTO_HTTPS,
                CURLOPT_USERAGENT => APP_NAME . '/' . APP_VERSION,
                CURLOPT_FAILONERROR => true,
            ];
            if (defined('CURLOPT_REDIR_PROTOCOLS')) $opts[CURLOPT_REDIR_PROTOCOLS] = CURLPROTO_HTTPS;
            curl_setopt_array($ch, $opts);
            $ok = curl_exec($ch);
            $err = curl_error($ch);
            $code = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
            curl_close($ch);
            fclose($fh);
            $good = $ok && $code >= 200 && $code < 400
                && is_file($tmp) && filesize($tmp) >= $minSize && filesize($tmp) <= $maxSize
                && hash_file('sha256', $tmp) === $expectedSha;
            if (!$good) {
                @unlink($tmp);
                json_error('Téléchargement du modèle impossible' . ($err ? ' : ' . $err : ''), 502);
            }
            @chmod($tmp, 0600);
            if (!@rename($tmp, $modelPath)) { @unlink($tmp); json_error('Installation du modèle impossible', 500); }
        }
        header_remove('Content-Security-Policy');
        header_remove('Pragma');
        header('Content-Type: application/octet-stream');
        header('Content-Disposition: inline; filename="UVDoc_grid.onnx.data"');
        header('Cache-Control: private, max-age=2592000, immutable');
        header('Content-Length: ' . filesize($modelPath));
        readfile($modelPath);
        exit;

    case 'status':
        json_out([
            'ok'          => true,
            'version'     => APP_VERSION,
            'dropbox'     => provider_status('dropbox'),
            'gdrive'      => provider_status('gdrive'),
            'maxUpload'   => max_upload_bytes(),
            'encrypt'     => (bool)cfg('encrypt_at_rest'),
            'totp'        => totp_active_secret() !== '',
            'totpSource'  => totp_source(),
            'retention'   => (int)cfg('retention_days'),
            'sessionIdle' => (int)cfg('session_idle_minutes'),
        ]);

    case 'logout':
        need_post($method);
        start_secure_session();
        audit('logout');
        logout_session();
        session_destroy();
        json_out(['ok' => true]);

    case 'list':
        $idx = idx_load();
        uasort($idx, fn($a, $b) => (int)$b['created'] <=> (int)$a['created']);
        json_out(['ok' => true, 'docs' => array_values(array_map('public_entry', $idx))]);

    case 'upload':
        need_post($method);
        @set_time_limit(600);
        $len = (int)($_SERVER['CONTENT_LENGTH'] ?? 0);
        if ($len > max_upload_bytes() + 1048576 || (empty($_FILES) && $len > 0)) {
            json_error('Fichier trop volumineux pour le serveur (max ' . round(max_upload_bytes() / 1048576) . ' Mo)', 413);
        }
        $f = $_FILES['pdf'] ?? null;
        if (!$f || !is_array($f) || ($f['error'] ?? 1) !== UPLOAD_ERR_OK || !is_uploaded_file($f['tmp_name'])) {
            json_error('Envoi incomplet (code ' . (int)($f['error'] ?? -1) . ')', 400);
        }
        if ($f['size'] <= 0 || $f['size'] > max_upload_bytes()) json_error('Taille invalide', 413);
        $fh = fopen($f['tmp_name'], 'rb');
        $head = fread($fh, 5);
        fseek($fh, -1024, SEEK_END);
        $tail = fread($fh, 1024);
        fclose($fh);
        if ($head !== '%PDF-' || strpos((string)$tail, '%%EOF') === false) json_error('Le fichier n\'est pas un PDF valide', 415);

        $title = clean_title((string)($_POST['title'] ?? ''));
        $pages = max(1, min(9999, (int)($_POST['pages'] ?? 1)));
        $ocr = !empty($_POST['ocr']);
        $targets = array_values(array_intersect(PROVIDERS, (array)json_decode((string)($_POST['targets'] ?? '[]'), true)));

        $id = bin2hex(random_bytes(12));
        $enc = (bool)cfg('encrypt_at_rest');
        if ($enc) {
            $file = $id . '.enc';
            if (!seal_file($f['tmp_name'], output_dir() . '/' . $file)) json_error('Écriture impossible dans OUTPUT', 500);
        } else {
            $ascii = function_exists('iconv') ? @iconv('UTF-8', 'ASCII//TRANSLIT//IGNORE', $title) : $title;
            $safe = preg_replace('/[^A-Za-z0-9._\- ]/', '_', $ascii ?: 'scan');
            $file = date('Y-m-d_His') . '_' . substr($id, 0, 6) . '_' . trim(substr($safe, 0, 80)) . '.pdf';
            if (!move_uploaded_file($f['tmp_name'], output_dir() . '/' . $file)) json_error('Écriture impossible dans OUTPUT', 500);
            $f['tmp_name'] = output_dir() . '/' . $file;
        }
        @chmod(output_dir() . '/' . $file, 0600);

        $entry = [
            'id' => $id, 'title' => $title, 'file' => $file, 'enc' => $enc,
            'created' => time(), 'size' => (int)$f['size'], 'pages' => $pages, 'ocr' => $ocr,
        ];
        // Vignette de la 1re page (JPEG, toujours chiffrée au repos)
        $t = $_FILES['thumb'] ?? null;
        if ($t && is_array($t) && ($t['error'] ?? 1) === UPLOAD_ERR_OK && is_uploaded_file($t['tmp_name'])
            && $t['size'] > 0 && $t['size'] <= 400 * 1024) {
            $raw = (string)file_get_contents($t['tmp_name']);
            if (substr($raw, 0, 3) === "\xFF\xD8\xFF") {
                $tp = thumb_path($id);
                file_put_contents($tp, seal_string($raw));
                @chmod($tp, 0600);
                $entry['thumb'] = true;
            }
        }
        idx_update(function (array $idx) use ($entry) { $idx[$entry['id']] = $entry; return $idx; });
        audit('upload', ['id' => $id, 'size' => $f['size'], 'pages' => $pages]);

        $results = [];
        foreach ($targets as $p) {
            $results[$p] = push_entry($entry, $p, $f['tmp_name']);
            $entry[$p] = $results[$p];
        }
        json_out(['ok' => true, 'doc' => public_entry($entry), 'push' => $results]);

    case 'file':
        $e = get_entry((string)($_GET['id'] ?? ''));
        $p = doc_path($e);
        if (!is_file($p)) json_error('Fichier absent', 404);
        $inline = !empty($_GET['inline']);
        $name = $e['title'] . '.pdf';
        $ascii = preg_replace('/[^A-Za-z0-9._\- ]/', '_', $name);
        header_remove('Content-Security-Policy');
        header('Content-Type: application/pdf');
        header('Content-Disposition: ' . ($inline ? 'inline' : 'attachment') . '; filename="' . $ascii . '"; filename*=UTF-8\'\'' . rawurlencode($name));
        header('Cache-Control: private, no-store');
        audit('download', ['id' => $e['id']]);
        if (!empty($e['enc'])) {
            header('Content-Length: ' . max(0, (int)$e['size']));
            $out = fopen('php://output', 'wb');
            if (!open_file_to($p, $out)) error_log('FLOWIM Scan: déchiffrement impossible ' . $e['id']);
            fclose($out);
        } else {
            header('Content-Length: ' . filesize($p));
            readfile($p);
        }
        exit;

    case 'thumb':
        $e = get_entry((string)($_GET['id'] ?? ''));
        $tp = thumb_path($e['id']);
        $raw = is_file($tp) ? open_string((string)file_get_contents($tp)) : null;
        if ($raw === null) json_error('Vignette absente', 404);
        header_remove('Pragma');
        header('Content-Type: image/jpeg');
        header('Content-Security-Policy: default-src \'none\'');
        header('Cache-Control: private, max-age=604800, immutable');
        header('Content-Length: ' . strlen($raw));
        echo $raw;
        exit;

    case 'delete':
        need_post($method);
        $e = get_entry((string)($_POST['id'] ?? ''));
        doc_delete_file($e);
        idx_update(function (array $idx) use ($e) { unset($idx[$e['id']]); return $idx; });
        audit('delete', ['id' => $e['id']]);
        json_out(['ok' => true]);

    case 'delete_many':
        need_post($method);
        $ids = json_decode((string)($_POST['ids'] ?? '[]'), true);
        if (!is_array($ids) || !$ids || count($ids) > 500) json_error('Sélection invalide');
        $ids = array_values(array_filter($ids, fn($i) => is_string($i) && valid_doc_id($i)));
        $done = [];
        idx_update(function (array $idx) use ($ids, &$done) {
            foreach ($ids as $id) {
                if (empty($idx[$id])) continue;
                doc_delete_file($idx[$id]);
                unset($idx[$id]);
                $done[] = $id;
            }
            return $idx;
        });
        audit('delete_many', ['n' => count($done)]);
        json_out(['ok' => true, 'deleted' => $done]);

    case 'rename':
        need_post($method);
        $e = get_entry((string)($_POST['id'] ?? ''));
        $title = clean_title((string)($_POST['title'] ?? ''));
        idx_update(function (array $idx) use ($e, $title) { $idx[$e['id']]['title'] = $title; return $idx; });
        json_out(['ok' => true, 'title' => $title]);

    case 'push':
        need_post($method);
        $e = get_entry((string)($_POST['id'] ?? ''));
        $p = (string)($_POST['provider'] ?? '');
        if (!in_array($p, PROVIDERS, true)) json_error('Destination inconnue');
        $res = push_entry($e, $p);
        json_out(['ok' => $res['ok'], 'result' => $res, 'error' => $res['error'] ?? null]);

    case 'oauth_start':
        $p = (string)($_GET['provider'] ?? '');
        if (!in_array($p, PROVIDERS, true) || !provider_configured($p)) json_error('Fournisseur non configuré');
        start_secure_session();
        if (!csrf_check($_GET['csrf'] ?? null)) json_error('Jeton CSRF invalide', 403);
        $state = bin2hex(random_bytes(24));
        $_SESSION['oauth'] = ['state' => $state, 'provider' => $p, 'at' => time()];
        session_write_close();
        header('Location: ' . oauth_authorize_url($p, $state), true, 302);
        exit;

    /* --------------------------------------------- double authentification */

    case 'totp_begin':
        // Étape 1 : mot de passe redemandé, puis QR du secret (nouveau ou existant)
        need_post($method);
        if (login_locked_for() > 0) json_error('Trop de tentatives, réessayez plus tard', 429);
        if (!password_verify((string)($_POST['password'] ?? ''), (string)cfg('password_hash'))) {
            login_register_failure();
            audit('totp_bad_password');
            usleep(random_int(800000, 1500000));
            json_error('Mot de passe incorrect', 403);
        }
        $current = totp_active_secret();
        start_secure_session();
        if ($current !== '') {
            unset($_SESSION['totp_pending']);
            session_write_close();
            audit('totp_show');
            json_out(['ok' => true, 'mode' => 'existing', 'uri' => totp_uri($current), 'secret' => $current]);
        }
        $secret = b32_encode(random_bytes(20));
        $_SESSION['totp_pending'] = ['secret' => $secret, 'at' => time()];
        session_write_close();
        json_out(['ok' => true, 'mode' => 'new', 'uri' => totp_uri($secret), 'secret' => $secret]);

    case 'totp_confirm':
        // Étape 2 : le code affiché par l'app prouve que l'ajout a fonctionné
        need_post($method);
        start_secure_session();
        $p = $_SESSION['totp_pending'] ?? null;
        if (!is_array($p) || time() - (int)$p['at'] > 900) { session_write_close(); json_error('Délai dépassé, recommencez', 400); }
        if (!totp_verify((string)$p['secret'], (string)($_POST['code'] ?? ''))) { session_write_close(); json_error('Code incorrect. Vérifiez que le téléphone est à l\'heure automatique.', 400); }
        unset($_SESSION['totp_pending']);
        session_write_close();
        totp_store((string)$p['secret']);
        audit('totp_enabled');
        json_out(['ok' => true]);

    case 'totp_disable':
        need_post($method);
        if (totp_source() === 'config') json_error('La 2FA est définie dans private/config.php : videz totp_secret dans ce fichier.', 400);
        if (login_locked_for() > 0) json_error('Trop de tentatives, réessayez plus tard', 429);
        $okP = password_verify((string)($_POST['password'] ?? ''), (string)cfg('password_hash'));
        $okC = totp_verify(totp_active_secret(), (string)($_POST['code'] ?? ''));
        if (!$okP || !$okC) {
            login_register_failure();
            usleep(random_int(800000, 1500000));
            json_error('Mot de passe ou code incorrect', 403);
        }
        totp_store(null);
        audit('totp_disabled');
        json_out(['ok' => true]);

    case 'disconnect':
        need_post($method);
        $p = (string)($_POST['provider'] ?? '');
        if (!in_array($p, PROVIDERS, true)) json_error('Fournisseur inconnu');
        provider_disconnect($p);
        audit('disconnect_' . $p);
        json_out(['ok' => true]);

    default:
        json_error('Action inconnue', 404);
}
