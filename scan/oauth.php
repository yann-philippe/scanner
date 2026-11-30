<?php
/**
 * FLOWIM Scan - retour OAuth (Dropbox / Google)
 */
declare(strict_types=1);
define('FLOWIM_SCAN', 1);
require __DIR__ . '/lib/bootstrap.php';

require_https();
security_headers('html');

if (!app_configured()) { http_response_code(503); exit; }
start_secure_session();

$back = base_path();
if (!is_logged_in()) { header('Location: ' . $back, true, 303); exit; }

$o = $_SESSION['oauth'] ?? null;
unset($_SESSION['oauth']);
$state = (string)($_GET['state'] ?? '');

if (!is_array($o) || $state === '' || !hash_equals((string)$o['state'], $state) || time() - (int)$o['at'] > 600) {
    audit('oauth_bad_state');
    header('Location: ' . $back . '?oauth=error&msg=' . rawurlencode('Réponse OAuth invalide ou expirée'), true, 303);
    exit;
}
$p = (string)$o['provider'];

if (!empty($_GET['error'])) {
    header('Location: ' . $back . '?oauth=error&msg=' . rawurlencode('Autorisation refusée'), true, 303);
    exit;
}

$res = oauth_exchange($p, (string)($_GET['code'] ?? ''));
audit('oauth_' . $p, ['ok' => $res['ok'] ? 1 : 0]);
if ($res['ok']) {
    header('Location: ' . $back . '?oauth=ok&provider=' . $p, true, 303);
} else {
    header('Location: ' . $back . '?oauth=error&msg=' . rawurlencode($res['error']), true, 303);
}
