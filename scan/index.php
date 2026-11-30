<?php
/**
 * FLOWIM Scan - point d'entrée : assistant d'installation, connexion, application
 */
declare(strict_types=1);
define('FLOWIM_SCAN', 1);
require __DIR__ . '/lib/bootstrap.php';

require_https();
security_headers('html');
header('Content-Type: text/html; charset=utf-8');

$v = APP_VERSION;

function page_head(string $title, string $v): void
{
    echo '<!doctype html><html lang="fr"><head><meta charset="utf-8">'
        . '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
        . '<meta name="robots" content="noindex,nofollow">'
        . '<meta name="theme-color" content="#0f1115">'
        . '<meta name="apple-mobile-web-app-capable" content="yes">'
        . '<meta name="mobile-web-app-capable" content="yes">'
        . '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">'
        . '<meta name="apple-mobile-web-app-title" content="Scan">'
        . '<link rel="manifest" href="manifest.webmanifest?v=' . $v . '">'
        . '<link rel="icon" href="assets/icons/icon-192.png?v=' . $v . '">'
        . '<link rel="apple-touch-icon" href="assets/icons/apple-touch-icon.png?v=' . $v . '">'
        . '<link rel="stylesheet" href="assets/app.css?v=' . $v . '">'
        . '<title>' . h($title) . '</title></head>';
}

/* ======================================================= 1. INSTALLATION */
if (!app_configured()) {
    $checks = [
        ['PHP ≥ 7.4', version_compare(PHP_VERSION, '7.4', '>='), PHP_VERSION],
        ['Extension sodium (chiffrement)', function_exists('sodium_crypto_secretstream_xchacha20poly1305_init_push'), ''],
        ['Extension cURL (Dropbox / Drive)', function_exists('curl_init'), ''],
        ['HTTPS', is_https(), ''],
        ['base_url renseignée', cfg('base_url') !== '', cfg('base_url')],
        ['Dossier data inscriptible', is_writable(data_dir()), ''],
        ['Dossier OUTPUT inscriptible', is_writable(output_dir()), ''],
        ['Limite upload PHP', true, round(max_upload_bytes() / 1048576) . ' Mo'],
    ];
    $gen = null;
    $err = '';
    if (($_SERVER['REQUEST_METHOD'] ?? '') === 'POST') {
        $p1 = (string)($_POST['p1'] ?? '');
        $p2 = (string)($_POST['p2'] ?? '');
        if (strlen($p1) < 12) $err = 'Mot de passe trop court (12 caractères minimum).';
        elseif ($p1 !== $p2) $err = 'Les deux mots de passe diffèrent.';
        else {
            $algo = defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_DEFAULT;
            $gen = [
                'password_hash' => password_hash($p1, $algo),
                'enc_key'       => cfg('enc_key') !== '' ? cfg('enc_key') : base64_encode(random_bytes(32)),
            ];
        }
    }
    page_head('Installation - ' . APP_NAME, $v);
    echo '<body class="page-setup"><main class="setup">';
    echo '<h1>' . APP_NAME . ' <small>v' . APP_VERSION . '</small></h1><h2>Assistant d\'installation</h2>';
    echo '<p class="muted">Cette page disparaît dès que <code>private/config.php</code> est complété. Elle n\'enregistre rien : elle calcule les valeurs à coller dans le fichier.</p>';
    echo '<ul class="checks">';
    foreach ($checks as [$label, $ok, $info]) {
        echo '<li class="' . ($ok ? 'ok' : 'ko') . '">' . ($ok ? '✓' : '✗') . ' ' . h($label) . ($info !== '' ? ' <span class="muted">(' . h((string)$info) . ')</span>' : '') . '</li>';
    }
    echo '</ul>';
    if ($gen) {
        echo '<h3>Valeurs à copier dans <code>private/config.php</code></h3>';
        echo '<textarea class="code" readonly rows="4">'
            . h("'password_hash' => '" . $gen['password_hash'] . "',\n"
            . "'enc_key'       => '" . $gen['enc_key'] . "',") . '</textarea>';
        echo '<p class="warn">Sauvegardez <b>enc_key</b> dans votre gestionnaire de mots de passe : sans elle, les documents stockés sont irrécupérables.</p>';
        echo '<p>Puis envoyez le fichier sur le serveur et rechargez cette page.</p>';
        echo '<p class="muted">La double authentification s\'active ensuite depuis l\'app : Réglages &gt; Double authentification (QR code, rien à recopier).</p>';
    } else {
        if ($err) echo '<p class="error">' . h($err) . '</p>';
        echo '<form method="post" class="card" autocomplete="off">'
            . '<label>Mot de passe (12 caractères min.)<input type="password" name="p1" required minlength="12" autocomplete="new-password"></label>'
            . '<label>Confirmer<input type="password" name="p2" required minlength="12" autocomplete="new-password"></label>'
            . '<button class="btn primary" type="submit">Générer la configuration</button></form>';
    }
    echo '</main></body></html>';
    exit;
}

start_secure_session();

/* ========================================================== 2. CONNEXION */
$loginError = '';
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'POST' && isset($_POST['login'])) {
    $locked = login_locked_for();
    if ($locked > 0) {
        $loginError = 'Trop de tentatives. Réessayez dans ' . ceil($locked / 60) . ' min.';
    } elseif (!csrf_check($_POST['csrf'] ?? null)) {
        $loginError = 'Session expirée, réessayez.';
    } else {
        $okPass = password_verify((string)($_POST['password'] ?? ''), (string)cfg('password_hash'));
        $secret = totp_active_secret();
        $okTotp = $secret === '' || totp_verify($secret, (string)($_POST['code'] ?? ''));
        if ($okPass && $okTotp) {
            login_register_success();
            login_session();
            audit('login_ok');
            header('Location: ' . base_path(), true, 303);
            exit;
        }
        login_register_failure();
        audit('login_fail');
        usleep(random_int(800000, 1500000));
        $loginError = 'Identifiants incorrects.';
    }
}

if (!is_logged_in()) {
    page_head('Connexion - ' . APP_NAME, $v);
    echo '<body class="page-login"><main class="login">'
        . '<img src="assets/icons/icon-192.png?v=' . $v . '" alt="" width="72" height="72">'
        . '<h1>' . APP_NAME . '</h1>'
        . '<form method="post" class="card" autocomplete="on">'
        . '<input type="hidden" name="login" value="1"><input type="hidden" name="csrf" value="' . h(csrf_token()) . '">'
        . '<label>Mot de passe<input type="password" name="password" required autocomplete="current-password" autofocus></label>';
    if (totp_active_secret() !== '') {
        echo '<label>Code à 6 chiffres<input type="text" name="code" required inputmode="numeric" pattern="[0-9 ]{6,7}" maxlength="7" autocomplete="one-time-code"></label>';
    }
    if ($loginError) echo '<p class="error">' . h($loginError) . '</p>';
    echo '<button class="btn primary" type="submit">Se connecter</button></form></main></body></html>';
    exit;
}

/* ======================================================== 3. APPLICATION */
page_head(APP_NAME, $v);
?>
<body>
<meta name="csrf" content="<?= h(csrf_token()) ?>">
<meta name="app-version" content="<?= h(APP_VERSION) ?>">

<svg width="0" height="0" class="sprite" aria-hidden="true">
  <symbol id="i-camera" viewBox="0 0 24 24"><path d="M9 4h6l1.5 2H20a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3.5L9 4z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="13" r="4" fill="none" stroke="currentColor" stroke-width="1.8"/></symbol>
  <symbol id="i-image" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="9" cy="10" r="2" fill="currentColor"/><path d="M4 18l5-5 4 4 3-3 4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></symbol>
  <symbol id="i-check" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-rotate" viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-crop" viewBox="0 0 24 24"><path d="M6 2v14a2 2 0 0 0 2 2h14M2 6h14a2 2 0 0 1 2 2v14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></symbol>
  <symbol id="i-trash" viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-back" viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-history" viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-gear" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" fill="none" stroke="currentColor" stroke-width="1.5"/></symbol>
  <symbol id="i-pdf" viewBox="0 0 24 24"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8l-5-5z M14 3v5h5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M8.5 13h7M8.5 16.5h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></symbol>
  <symbol id="i-left" viewBox="0 0 24 24"><path d="M14 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-right" viewBox="0 0 24 24"><path d="M10 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-download" viewBox="0 0 24 24"><path d="M12 4v11m0 0l-4.5-4.5M12 15l4.5-4.5M5 20h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-eye" viewBox="0 0 24 24"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/></symbol>
  <symbol id="i-send" viewBox="0 0 24 24"><path d="M4 12l16-8-6 16-2.5-6.5L4 12z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></symbol>
  <symbol id="i-auto" viewBox="0 0 24 24"><path d="M12 3l1.8 4.7L18.5 9l-4.7 1.8L12 15.5l-1.8-4.7L5.5 9l4.7-1.3L12 3zM18 15l.9 2.1L21 18l-2.1.9L18 21l-.9-2.1L15 18l2.1-.9L18 15z" fill="currentColor"/></symbol>
  <symbol id="i-full" viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-close" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></symbol>
  <symbol id="i-torch" viewBox="0 0 24 24"><path d="M13 2L5 13h6l-1 9 8-11h-6l1-9z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></symbol>
  <symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></symbol>
  <symbol id="i-share" viewBox="0 0 24 24"><path d="M12 3v12M12 3L8 7M12 3l4 4M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-edit" viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></symbol>
  <symbol id="i-filter" viewBox="0 0 24 24"><circle cx="9" cy="9" r="5.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="15" cy="15" r="5.5" fill="none" stroke="currentColor" stroke-width="1.8"/></symbol>
  <symbol id="i-merge" viewBox="0 0 24 24"><rect x="4" y="3" width="10" height="13" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M10 8h9.5a.5.5 0 0 1 .5.5V20a1 1 0 0 1-1 1H11a1 1 0 0 1-1-1V8z" fill="none" stroke="currentColor" stroke-width="1.8"/></symbol>
  <symbol id="i-curve" viewBox="0 0 24 24"><path d="M4 8c5-4 11-4 16 0M4 8v10c5-3 11-3 16 0V8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></symbol>
  <symbol id="i-straight" viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="1" fill="none" stroke="currentColor" stroke-width="1.8"/></symbol>
</svg>

<!-- ============================== ACCUEIL : scan en cours + documents -->
<section id="screen-home" class="screen active">
  <header class="topbar">
    <div class="brand"><img src="assets/icons/icon-192.png?v=<?= $v ?>" alt="" width="28" height="28"><span>Scan</span></div>
    <div class="actions">
      <button class="icon-btn" data-go="settings" title="Réglages" aria-label="Réglages"><svg><use href="#i-gear"/></svg></button>
    </div>
  </header>
  <nav class="tabs" role="tablist">
    <button role="tab" data-tab="scan" class="on" aria-selected="true">Scan en cours <b id="tab-scan-n" class="tab-n" hidden></b></button>
    <button role="tab" data-tab="docs" aria-selected="false">Mes documents <b id="tab-docs-n" class="tab-n" hidden></b></button>
  </nav>
  <div class="home-body" id="pane-scan">
    <div class="pane-bar">
      <span id="scan-info" class="muted small"></span>
      <button class="link-btn" id="scan-select" hidden>Sélectionner</button>
    </div>
    <div id="empty" class="empty">
      <svg class="big"><use href="#i-pdf"/></svg>
      <p>Photographiez un document.<br><span class="muted">Posez-le sur un fond contrasté, bien éclairé.</span></p>
      <button class="btn small" id="empty-docs" hidden>Ouvrir un document existant</button>
    </div>
    <div id="pages" class="pages" aria-live="polite"></div>
  </div>
  <div class="home-body" id="pane-docs" hidden>
    <div class="pane-bar">
      <input type="search" id="hist-search" class="search" placeholder="Rechercher un titre" autocomplete="off">
      <button class="link-btn" id="docs-select">Sélectionner</button>
    </div>
    <div id="hist-list" class="hist"></div>
  </div>
  <footer class="bottombar" id="bar-main">
    <button id="btn-import" class="side-btn"><svg><use href="#i-image"/></svg><span>Importer</span></button>
    <button id="btn-shoot" class="shoot" aria-label="Prendre une photo"><svg><use href="#i-camera"/></svg></button>
    <button id="btn-finish" class="side-btn" disabled><svg><use href="#i-pdf"/></svg><span>Terminer</span><b id="page-count" class="badge" hidden>0</b></button>
  </footer>
  <footer class="selbar" id="bar-sel" hidden>
    <div class="selbar-head">
      <button class="link-btn" id="sel-cancel">OK</button>
      <b id="sel-count">0</b>
      <button class="link-btn" id="sel-all">Tout</button>
    </div>
    <div class="selbar-actions" id="sel-actions"></div>
  </footer>
</section>

<!-- ============================== SCANNER EN RAFALE (caméra en direct) -->
<section id="screen-live" class="screen dark">
  <div id="live-stage" class="live-stage">
    <video id="live-video" playsinline muted autoplay></video>
    <canvas id="live-overlay"></canvas>
    <div id="live-flash" class="flash" hidden></div>
    <div id="live-ok" class="live-ok" hidden><span class="live-ok-ring"><svg><use href="#i-check"/></svg></span><b id="live-ok-n"></b></div>
    <div id="live-hint" class="live-hint">Visez le document</div>
  </div>
  <header class="live-top">
    <button class="icon-btn" id="live-close" aria-label="Fermer"><svg><use href="#i-close"/></svg></button>
    <button class="pill" id="live-auto" aria-pressed="true">Auto</button>
    <span class="live-res" id="live-res"></span>
    <button class="icon-btn" id="live-torch" hidden aria-label="Lampe"><svg><use href="#i-torch"/></svg></button>
    <button class="icon-btn" id="live-native" aria-label="Appareil photo iOS (une photo HD)"><svg><use href="#i-camera"/></svg></button>
  </header>
  <footer class="live-bottom">
    <button id="live-thumb" class="live-thumb" aria-label="Terminer"><img id="live-thumb-img" alt="" hidden><b id="live-count" class="badge" hidden>0</b></button>
    <button id="live-shutter" class="shoot live-shoot" aria-label="Capturer"><svg class="ring" viewBox="0 0 100 100"><circle class="ring-bg" cx="50" cy="50" r="44"/><circle id="live-ring" class="ring-fg" cx="50" cy="50" r="44"/></svg></button>
    <button id="live-done" class="side-btn"><svg><use href="#i-check"/></svg><span>Terminé</span></button>
  </footer>
</section>

<!-- ============================== RECADRAGE -->
<section id="screen-crop" class="screen dark">
  <header class="topbar">
    <button class="icon-btn" id="crop-cancel" aria-label="Annuler"><svg><use href="#i-back"/></svg></button>
    <div class="title">Recadrer</div>
    <div class="actions"></div>
  </header>
  <div id="crop-stage" class="stage">
    <div id="crop-tip" class="crop-tip">Points des côtés : courber le bord (page de livre). Double-tap : bord droit.</div>
    <img id="crop-img" alt="">
    <svg id="crop-svg"><polygon id="crop-poly"/><g id="crop-handles"></g></svg>
    <canvas id="loupe" width="140" height="140" hidden></canvas>
  </div>
  <footer class="toolbar">
    <button class="tool" id="crop-auto"><svg><use href="#i-auto"/></svg><span>Auto</span></button>
    <button class="tool" id="crop-full"><svg><use href="#i-full"/></svg><span>Tout</span></button>
    <button class="tool" id="crop-straight" hidden><svg><use href="#i-straight"/></svg><span>Bords droits</span></button>
    <button class="tool primary" id="crop-ok"><svg><use href="#i-check"/></svg><span>Valider</span></button>
  </footer>
</section>

<!-- ============================== RÉGLAGE DE LA PAGE -->
<section id="screen-adjust" class="screen dark">
  <header class="topbar">
    <button class="icon-btn" id="adj-back" aria-label="Retour"><svg><use href="#i-back"/></svg></button>
    <div class="title" id="adj-title">Page</div>
    <div class="actions">
      <button class="icon-btn danger" id="adj-delete" aria-label="Supprimer la page"><svg><use href="#i-trash"/></svg></button>
    </div>
  </header>
  <div class="stage">
    <canvas id="adj-canvas"></canvas>
    <div id="adj-busy" class="busy" hidden><div class="spinner"></div></div>
  </div>
  <div class="adjust-panel">
    <button type="button" id="adj-ai" class="ai-btn"><svg><use href="#i-auto"/></svg><span id="adj-ai-label">Aplatir la page</span></button>
    <div class="chips" id="adj-modes" role="radiogroup">
      <button data-mode="auto" role="radio">Auto</button>
      <button data-mode="color" role="radio">Couleur</button>
      <button data-mode="gray" role="radio">Gris</button>
      <button data-mode="bw" role="radio">N&amp;B</button>
      <button data-mode="original" role="radio">Original</button>
    </div>
    <label class="slider" id="adj-intensity-wrap"><span id="adj-intensity-label">Blanchiment</span><input type="range" id="adj-intensity" min="0" max="100" step="1"></label>
  </div>
  <footer class="toolbar adjust-tools">
    <button class="tool" id="adj-crop"><svg><use href="#i-crop"/></svg><span>Recadrer</span></button>
    <button class="tool" id="adj-rotate"><svg><use href="#i-rotate"/></svg><span>Pivoter</span></button>
    <button class="tool" id="adj-retake"><svg><use href="#i-camera"/></svg><span>Reprendre</span></button>
    <button class="tool danger" id="adj-delete-tool"><svg><use href="#i-trash"/></svg><span>Supprimer</span></button>
    <button class="tool" id="adj-next"><svg><use href="#i-plus"/></svg><span>Page suiv.</span></button>
    <button class="tool primary" id="adj-ok"><svg><use href="#i-check"/></svg><span>OK</span></button>
  </footer>
</section>

<!-- ============================== RÉGLAGES -->
<section id="screen-settings" class="screen">
  <header class="topbar">
    <button class="icon-btn" data-go="home" aria-label="Retour"><svg><use href="#i-back"/></svg></button>
    <div class="title">Réglages</div>
    <div class="actions"></div>
  </header>
  <div class="list-body settings">
    <h3>Connexions</h3>
    <div class="card conn" id="conn-dropbox"></div>
    <div class="card conn" id="conn-gdrive"></div>

    <h3>Sécurité</h3>
    <div class="card conn" id="conn-2fa"></div>

    <h3>Numérisation</h3>
    <div class="card">
      <label class="row">Mode par défaut
        <select id="set-mode"><option value="auto">Auto (magique)</option><option value="color">Couleur</option><option value="gray">Gris</option><option value="bw">N&amp;B</option><option value="original">Original</option></select>
      </label>
      <label class="row">Prise de vue
        <select id="set-capture"><option value="live">Scanner en rafale</option><option value="native">Appareil photo iOS</option></select>
      </label>
      <label class="row">Qualité
        <select id="set-quality"><option value="std">Standard (≈200 dpi)</option><option value="hq">Haute (≈300 dpi)</option></select>
      </label>
      <label class="row">Langue OCR
        <select id="set-lang"><option value="fra">Français</option><option value="fra+eng">Français + anglais</option><option value="eng">Anglais</option></select>
      </label>
      <label class="row check"><input type="checkbox" id="set-rotate"> Orientation automatique du texte (IA)</label>
      <label class="row check"><input type="checkbox" id="set-trimbg"> Effacer les restes de fond au bord des pages</label>
      <label class="row check"><input type="checkbox" id="set-flatten"> Aplatir les pages courbes (expérimental)</label>
      <label class="row check"><input type="checkbox" id="set-neural"> Détection neuronale des coins (DocCornerNet, sur l'appareil)</label>
      <label class="row check"><input type="checkbox" id="set-flash"> Flash à la prise de vue (scanner en rafale)</label>
      <label class="row check"><input type="checkbox" id="set-liveauto"> Déclenchement automatique quand la page est stable</label>
      <label class="row check"><input type="checkbox" id="set-quick"> Appareil photo iOS : recadrage sans confirmation</label>
      <label class="row check"><input type="checkbox" id="set-draft"> Conserver le document en cours si l'app se ferme</label>
      <label class="row check"><input type="checkbox" id="set-cleanup"> Nettoyer automatiquement les photos locales après sauvegarde</label>
    </div>

    <h3>Stockage local</h3>
    <div class="card">
      <div class="row"><span id="storage-usage" class="muted small">Calcul du stockage…</span></div>
      <div class="row"><button type="button" class="btn small" id="btn-clear-work">Libérer l'espace de travail maintenant</button></div>
      <p class="muted small" style="margin:10px 14px 14px">Supprime uniquement les photos, rendus et brouillons locaux du document en cours. Le cache technique de l'app et les PDF déjà sauvegardés ne sont pas supprimés.</p>
    </div>

    <h3>Serveur</h3>
    <div class="card" id="server-info"></div>

    <button class="btn danger wide" id="btn-logout">Se déconnecter</button>
    <p class="muted center small"><?= APP_NAME ?> v<?= APP_VERSION ?> - FLOWIM STUDIO</p>
  </div>
</section>

<!-- ============================== FINALISATION -->
<dialog id="dlg-finish" class="sheet">
  <form method="dialog" id="finish-form">
    <h2>Créer le PDF</h2>
    <label class="field">Titre du document
      <div class="title-input"><input type="text" id="fin-title" maxlength="120" required autocomplete="off" enterkeyhint="done"><button type="button" id="fin-title-clear" class="icon-btn small" aria-label="Effacer">×</button></div>
    </label>
    <label class="field">Taille du PDF
      <select id="fin-size" class="size-select">
        <option value="std">Qualité maximale (≈200-300 dpi)</option>
        <option value="compact">Compact (≈150 dpi) - recommandé pour l'envoi</option>
        <option value="min">Minimal (≈100 dpi) - fichiers très légers</option>
      </select>
    </label>
    <div class="opts">
      <label class="check" id="fin-replace-wrap" hidden><input type="checkbox" id="fin-replace"> <span id="fin-replace-label">Remplacer l'original</span></label>
      <label class="check"><input type="checkbox" id="fin-ocr"> OCR (texte cherchable et copiable)</label>
      <label class="check"><input type="checkbox" id="fin-dropbox"> Envoyer vers Dropbox</label>
      <label class="check"><input type="checkbox" id="fin-gdrive"> Envoyer vers Google Drive</label>
      <label class="check"><input type="checkbox" id="fin-local"> Télécharger aussi sur cet appareil</label>
      <p class="muted small">Une copie chiffrée est toujours conservée sur le serveur (OUTPUT).</p>
    </div>
    <ol id="fin-steps" class="steps" hidden></ol>
    <div class="progress" id="fin-progress" hidden><div></div></div>
    <p id="fin-error" class="error" hidden></p>
    <div class="sheet-actions" id="fin-actions">
      <button type="button" class="btn" id="fin-cancel">Annuler</button>
      <button type="button" class="btn primary" id="fin-go"><svg><use href="#i-send"/></svg> Créer et envoyer</button>
    </div>
    <div class="sheet-actions" id="fin-done" hidden>
      <button type="button" class="btn" id="fin-close">Fermer</button>
      <button type="button" class="btn primary" id="fin-new"><svg><use href="#i-plus"/></svg> Nouveau document</button>
    </div>
  </form>
</dialog>

<!-- ============================== FEUILLE D'ACTIONS -->
<dialog id="dlg-sheet" class="sheet action-sheet">
  <div id="sheet-body"></div>
</dialog>

<!-- ============================== DOUBLE AUTHENTIFICATION -->
<dialog id="dlg-2fa" class="sheet">
  <form method="dialog" id="tfa-form"></form>
</dialog>

<div id="toast" class="toast" role="status" hidden></div>
<div id="global-busy" class="busy full" hidden><div class="spinner"></div><p id="global-busy-text"></p></div>

<input type="file" id="in-camera" accept="image/*" capture="environment" hidden>
<input type="file" id="in-import" accept="image/*,application/pdf,.pdf" multiple hidden>

<script src="vendor/qrcode/qrcode.js?v=<?= $v ?>"></script>
<script type="module" src="assets/app.js?v=<?= $v ?>"></script>
</body>
</html>
