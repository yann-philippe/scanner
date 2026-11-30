<?php
/**
 * FLOWIM Scan - bootstrap commun (config, sécurité, session, helpers)
 */
declare(strict_types=1);

if (!defined('FLOWIM_SCAN')) { http_response_code(403); exit; }

const APP_VERSION = '2.5.6';
const APP_NAME    = 'FLOWIM Scan';

error_reporting(E_ALL);
ini_set('display_errors', '0');
ini_set('log_errors', '1');

define('APP_ROOT', dirname(__DIR__));
date_default_timezone_set('Europe/Paris');

require_once __DIR__ . '/crypto.php';
require_once __DIR__ . '/totp.php';
require_once __DIR__ . '/store.php';
require_once __DIR__ . '/cloud.php';

/* ------------------------------------------------------------------ config */

function cfg(?string $key = null, $default = null)
{
    static $c = null;
    if ($c === null) {
        $file = APP_ROOT . '/private/config.php';
        $c = is_file($file) ? (require $file) : [];
        if (!is_array($c)) $c = [];
        $c += [
            'base_url'             => '',
            'password_hash'        => '',
            'totp_secret'          => '',
            'enc_key'              => '',
            'encrypt_at_rest'      => true,
            'session_idle_minutes' => 720,
            'session_max_days'     => 7,
            'max_upload_mb'        => 64,
            'retention_days'       => 0,
            'login_max_attempts'   => 5,
            'login_lock_minutes'   => 15,
            'dropbox'              => [],
            'gdrive'               => [],
            'data_dir'             => APP_ROOT . '/private/data',
            'output_dir'           => APP_ROOT . '/OUTPUT',
        ];
        $c['dropbox'] += ['app_key' => '', 'app_secret' => '', 'folder' => ''];
        $c['gdrive']  += ['client_id' => '', 'client_secret' => '', 'folder_name' => 'Scans'];
        $c['base_url'] = rtrim((string)$c['base_url'], '/');
        @date_default_timezone_set((string)($c['timezone'] ?? 'Europe/Paris'));
    }
    if ($key === null) return $c;
    return $c[$key] ?? $default;
}

function app_configured(): bool
{
    return cfg('password_hash') !== '' && enc_key_valid() && cfg('base_url') !== '';
}

function base_path(): string
{
    $p = parse_url(cfg('base_url'), PHP_URL_PATH);
    return rtrim($p ?: '/', '/') . '/';
}

function data_dir(string $sub = ''): string
{
    $d = rtrim((string)cfg('data_dir'), '/');
    $path = $sub === '' ? $d : $d . '/' . $sub;
    if (!is_dir($path)) {
        @mkdir($path, 0700, true);
    }
    // Défense en profondeur : chaque dossier de données refuse tout accès web
    $root = $d;
    if (is_dir($root) && !is_file($root . '/.htaccess')) {
        @file_put_contents($root . '/.htaccess', "Require all denied\n<IfModule !mod_authz_core.c>\nDeny from all\n</IfModule>\n");
        @file_put_contents($root . '/index.html', '');
    }
    return $path;
}

function output_dir(): string
{
    $d = rtrim((string)cfg('output_dir'), '/');
    if (!is_dir($d)) @mkdir($d, 0700, true);
    if (!is_file($d . '/.htaccess')) {
        @file_put_contents($d . '/.htaccess', "Require all denied\n<IfModule !mod_authz_core.c>\nDeny from all\n</IfModule>\nOptions -Indexes\n");
    }
    if (!is_file($d . '/index.html')) @file_put_contents($d . '/index.html', '');
    return $d;
}

/* ---------------------------------------------------------------- headers */

function is_https(): bool
{
    return (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
        || (($_SERVER['SERVER_PORT'] ?? '') === '443')
        || (strtolower($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https');
}

function security_headers(string $kind = 'html'): void
{
    header_remove('X-Powered-By');
    header('X-Content-Type-Options: nosniff');
    header('Referrer-Policy: no-referrer');
    header('X-Frame-Options: DENY');
    header('Cross-Origin-Opener-Policy: same-origin');
    header('Cross-Origin-Resource-Policy: same-origin');
    header('Permissions-Policy: camera=(self), microphone=(), geolocation=(), payment=(), usb=()');
    header('Cache-Control: no-store, max-age=0');
    header('Pragma: no-cache');
    if (is_https()) header('Strict-Transport-Security: max-age=31536000');
    if ($kind === 'html') {
        header("Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; "
            . "connect-src 'self' https://huggingface.co https://*.hf.co; worker-src 'self'; manifest-src 'self'; font-src 'self'; object-src 'none'; "
            . "base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    } elseif ($kind === 'json') {
        header("Content-Security-Policy: default-src 'none'; frame-ancestors 'none'");
    }
}

function require_https(): void
{
    if (!is_https() && !in_array($_SERVER['REMOTE_ADDR'] ?? '', ['127.0.0.1', '::1'], true)) {
        http_response_code(403);
        exit('HTTPS obligatoire.');
    }
}

/* ---------------------------------------------------------------- session */

function start_secure_session(): void
{
    if (session_status() === PHP_SESSION_ACTIVE) return;
    $maxDays = max(1, (int)cfg('session_max_days'));
    ini_set('session.use_strict_mode', '1');
    ini_set('session.use_only_cookies', '1');
    ini_set('session.use_trans_sid', '0');
    ini_set('session.cookie_httponly', '1');
    ini_set('session.gc_maxlifetime', (string)($maxDays * 86400));
    ini_set('session.gc_probability', '1');
    ini_set('session.gc_divisor', '100');
    session_save_path(data_dir('sessions'));
    session_name('FSCANSID');
    session_set_cookie_params([
        'lifetime' => $maxDays * 86400,
        'path'     => base_path(),
        'secure'   => is_https(),
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
    session_start();
    if (empty($_SESSION['csrf'])) $_SESSION['csrf'] = bin2hex(random_bytes(32));
}

function csrf_token(): string
{
    return (string)($_SESSION['csrf'] ?? '');
}

function csrf_check(?string $token): bool
{
    $t = csrf_token();
    return $t !== '' && is_string($token) && hash_equals($t, $token);
}

function ua_fingerprint(): string
{
    return hash('sha256', (string)($_SERVER['HTTP_USER_AGENT'] ?? ''));
}

function is_logged_in(): bool
{
    $a = $_SESSION['auth'] ?? null;
    if (!is_array($a)) return false;
    $now = time();
    $idle = max(5, (int)cfg('session_idle_minutes')) * 60;
    $max  = max(1, (int)cfg('session_max_days')) * 86400;
    if (($now - (int)$a['last']) > $idle || ($now - (int)$a['since']) > $max || !hash_equals((string)$a['ua'], ua_fingerprint())) {
        logout_session();
        return false;
    }
    $_SESSION['auth']['last'] = $now;
    return true;
}

function login_session(): void
{
    session_regenerate_id(true);
    $_SESSION = [
        'auth' => ['since' => time(), 'last' => time(), 'ua' => ua_fingerprint()],
        'csrf' => bin2hex(random_bytes(32)),
    ];
}

function logout_session(): void
{
    $_SESSION = [];
    if (session_status() === PHP_SESSION_ACTIVE) {
        session_regenerate_id(true);
        $_SESSION['csrf'] = bin2hex(random_bytes(32));
    }
}

/* ------------------------------------------------------------ rate limit */

function client_ip(): string
{
    return (string)($_SERVER['REMOTE_ADDR'] ?? '0.0.0.0');
}

function ip_key(): string
{
    return hash_hmac('sha256', client_ip(), 'rl|' . cfg('enc_key'));
}

/** Retourne le nombre de secondes de blocage restantes (0 = libre). */
function login_locked_for(): int
{
    $rl = rl_load();
    $e = $rl[ip_key()] ?? null;
    if (!$e) return 0;
    $left = (int)($e['until'] ?? 0) - time();
    return $left > 0 ? $left : 0;
}

function login_register_failure(): void
{
    $max  = max(1, (int)cfg('login_max_attempts'));
    $lock = max(1, (int)cfg('login_lock_minutes')) * 60;
    rl_update(function (array $rl) use ($max, $lock) {
        $k = ip_key();
        $now = time();
        $e = $rl[$k] ?? ['n' => 0, 'first' => $now, 'until' => 0];
        if ($now - (int)$e['first'] > $lock) $e = ['n' => 0, 'first' => $now, 'until' => 0];
        $e['n']++;
        if ($e['n'] >= $max) {
            // blocage progressif : double à chaque nouveau blocage
            $e['locks'] = (int)($e['locks'] ?? 0) + 1;
            $e['until'] = $now + $lock * (2 ** min(5, $e['locks'] - 1));
            $e['n'] = 0;
            $e['first'] = $now;
        }
        $rl[$k] = $e;
        // purge des vieilles entrées
        foreach ($rl as $kk => $v) {
            if ($now - (int)($v['first'] ?? 0) > 86400 * 3 && (int)($v['until'] ?? 0) < $now) unset($rl[$kk]);
        }
        return $rl;
    });
}

function login_register_success(): void
{
    rl_update(function (array $rl) {
        unset($rl[ip_key()]);
        return $rl;
    });
}

/* ------------------------------------------------------------------ audit */

function audit(string $event, array $ctx = []): void
{
    $line = date('c') . ' ' . $event . ' ip=' . client_ip();
    foreach ($ctx as $k => $v) {
        $line .= ' ' . $k . '=' . preg_replace('/[^A-Za-z0-9_.:\-]/', '_', (string)$v);
    }
    $f = data_dir() . '/audit.log';
    if (is_file($f) && filesize($f) > 2 * 1024 * 1024) @rename($f, $f . '.1');
    @file_put_contents($f, $line . "\n", FILE_APPEND | LOCK_EX);
}

/* ----------------------------------------------------------------- helpers */

function json_out($data, int $code = 200): void
{
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function json_error(string $msg, int $code = 400, array $extra = []): void
{
    json_out(['ok' => false, 'error' => $msg] + $extra, $code);
}

function h(?string $s): string
{
    return htmlspecialchars((string)$s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}

function str_cut(string $s, int $len): string
{
    return function_exists('mb_substr') ? mb_substr($s, 0, $len, 'UTF-8') : substr($s, 0, $len);
}

function clean_title(string $t): string
{
    if (function_exists('normalizer_normalize')) {
        $n = normalizer_normalize($t, Normalizer::FORM_C);
        if ($n !== false) $t = $n;
    }
    if (!preg_match('//u', $t)) $t = ''; // UTF-8 invalide
    $t = preg_replace('/[\x00-\x1F\x7F\x{200B}-\x{200F}\x{202A}-\x{202E}\x{2066}-\x{2069}]/u', '', $t);
    $t = preg_replace('#[\\\\/:*?"<>|]+#u', '-', $t);
    $t = preg_replace('/\s+/u', ' ', $t);
    $t = trim($t, " .-\t");
    $t = str_cut($t, 120);
    $t = rtrim($t, ' .');
    if ($t === '' || $t === '.' || $t === '..') $t = 'Scan ' . date('Y-m-d H-i');
    if (preg_match('/\.pdf$/i', $t)) $t = substr($t, 0, -4);
    return $t;
}

function ini_bytes(string $v): int
{
    $v = trim($v);
    if ($v === '') return 0;
    $n = (int)$v;
    switch (strtolower(substr($v, -1))) {
        case 'g': $n *= 1024;
        case 'm': $n *= 1024;
        case 'k': $n *= 1024;
    }
    return $n;
}

function max_upload_bytes(): int
{
    $limits = [(int)cfg('max_upload_mb') * 1048576];
    foreach (['upload_max_filesize', 'post_max_size'] as $k) {
        $b = ini_bytes((string)ini_get($k));
        if ($b > 0) $limits[] = $b;
    }
    return min($limits);
}

/** Purge les documents plus vieux que retention_days (au plus une fois par heure). */
function maybe_purge(): void
{
    $days = (int)cfg('retention_days');
    if ($days <= 0) return;
    $stamp = data_dir() . '/last_purge';
    if (is_file($stamp) && time() - (int)@filemtime($stamp) < 3600) return;
    @touch($stamp);
    $limit = time() - $days * 86400;
    idx_update(function (array $idx) use ($limit) {
        foreach ($idx as $id => $e) {
            if ((int)$e['created'] < $limit) {
                doc_delete_file($e);
                unset($idx[$id]);
                audit('purge', ['id' => $id]);
            }
        }
        return $idx;
    });
}
