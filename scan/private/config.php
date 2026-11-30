<?php
/**
 * FLOWIM Scan - CONFIGURATION
 * Ce fichier n'est jamais accessible depuis le web (.htaccess + garde PHP).
 * 1) Ouvrez https://example.com/scan/ : tant que ce fichier n'est pas rempli,
 *    un assistant génère password_hash, enc_key et totp_secret à coller ici.
 * 2) Renseignez Dropbox / Google (voir GUIDE_INSTALLATION.md).
 */
defined('FLOWIM_SCAN') || exit;

return [
    // URL publique de l'app, sans slash final
    'base_url' => 'https://example.com/scan',

    // --- Accès -------------------------------------------------------------
'password_hash' => 'VOTRE_PASSWORD_HASH',
'enc_key'       => 'VOTRE_ENC_KEY',

    // --- Sécurité ----------------------------------------------------------
    'encrypt_at_rest'      => true, // PDF chiffrés dans OUTPUT (recommandé)
    'session_idle_minutes' => 720,  // déconnexion après 12 h d'inactivité
    'session_max_days'     => 7,    // reconnexion obligatoire au bout de 7 jours
    'login_max_attempts'   => 5,    // essais avant blocage de l'IP
    'login_lock_minutes'   => 15,   // durée du blocage (double à chaque récidive)

    // --- Documents ---------------------------------------------------------
    'max_upload_mb'  => 64,
    'retention_days' => 0,          // 0 = conservation illimitée dans OUTPUT

    // --- Dropbox (https://www.dropbox.com/developers/apps) ------------------
    'dropbox' => [
        'app_key'    => 'VOTRE_APP_KEY',
        'app_secret' => 'VOTRE_APP_SECRET',
        'folder'     => '/scan',         // sous-dossier dans Applications/<votre app>/ ('' = racine)
    ],

    // --- Google Drive (https://console.cloud.google.com) --------------------
    'gdrive' => [
        'client_id'     => '',
        'client_secret' => '',
        'folder_name'   => 'Scans', // dossier créé automatiquement dans votre Drive
    ],

    'timezone' => 'Europe/Paris',

    // --- Emplacements (optionnel) ------------------------------------------
    // Pour une sécurité maximale, déplacez ces dossiers HORS du dossier web
    // (ex. '/home/moncompte/scan-data') si votre hébergement le permet.
    'data_dir'   => __DIR__ . '/data',
    'output_dir' => dirname(__DIR__) . '/OUTPUT',
];
