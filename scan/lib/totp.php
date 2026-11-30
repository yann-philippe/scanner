<?php
/**
 * FLOWIM Scan - TOTP (RFC 6238), compatible Google Authenticator, Authy, 1Password...
 */
declare(strict_types=1);

if (!defined('FLOWIM_SCAN')) { http_response_code(403); exit; }

function b32_decode(string $s): string
{
    $alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    $s = strtoupper(preg_replace('/[^A-Za-z2-7]/', '', $s));
    $bits = '';
    for ($i = 0, $n = strlen($s); $i < $n; $i++) {
        $bits .= str_pad(decbin(strpos($alpha, $s[$i])), 5, '0', STR_PAD_LEFT);
    }
    $out = '';
    foreach (str_split($bits, 8) as $byte) {
        if (strlen($byte) === 8) $out .= chr(bindec($byte));
    }
    return $out;
}

function b32_encode(string $bin): string
{
    $alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    $bits = '';
    foreach (str_split($bin) as $c) $bits .= str_pad(decbin(ord($c)), 8, '0', STR_PAD_LEFT);
    $out = '';
    foreach (str_split($bits, 5) as $chunk) $out .= $alpha[bindec(str_pad($chunk, 5, '0'))];
    return $out;
}

function totp_code(string $secretB32, int $counter): string
{
    $key = b32_decode($secretB32);
    $bin = pack('N*', 0) . pack('N*', $counter);
    $hash = hash_hmac('sha1', $bin, $key, true);
    $o = ord($hash[19]) & 0xf;
    $v = ((ord($hash[$o]) & 0x7f) << 24) | ((ord($hash[$o + 1]) & 0xff) << 16) | ((ord($hash[$o + 2]) & 0xff) << 8) | (ord($hash[$o + 3]) & 0xff);
    return str_pad((string)($v % 1000000), 6, '0', STR_PAD_LEFT);
}

/** Vérifie un code (fenêtre +/-1) et refuse la réutilisation d'un code déjà consommé. */
function totp_verify(string $secretB32, string $code): bool
{
    $code = preg_replace('/\D/', '', $code);
    if (strlen($code) !== 6) return false;
    $now = intdiv(time(), 30);
    $lastFile = data_dir() . '/totp_last';
    $last = is_file($lastFile) ? (int)file_get_contents($lastFile) : 0;
    for ($d = -1; $d <= 1; $d++) {
        $ctr = $now + $d;
        if ($ctr <= $last) continue;
        if (hash_equals(totp_code($secretB32, $ctr), $code)) {
            @file_put_contents($lastFile, (string)$ctr, LOCK_EX);
            return true;
        }
    }
    return false;
}

/* ------------------------------------------------ 2FA gérée depuis l'app */

function totp_file(): string { return data_dir() . '/2fa.enc'; }

/** Secret actif : celui de config.php s'il est renseigné, sinon celui activé depuis l'app. */
function totp_active_secret(): string
{
    $c = (string)cfg('totp_secret');
    if ($c !== '') return $c;
    $d = sealed_json_read(totp_file());
    return (string)($d['secret'] ?? '');
}

function totp_source(): string
{
    if ((string)cfg('totp_secret') !== '') return 'config';
    return totp_active_secret() !== '' ? 'app' : '';
}

function totp_store(?string $secret): void
{
    if ($secret === null) { @unlink(totp_file()); return; }
    sealed_json_write(totp_file(), ['secret' => $secret, 'since' => time()]);
}

function totp_uri(string $secret): string
{
    $label = rawurlencode(APP_NAME);
    return 'otpauth://totp/' . $label . '?secret=' . $secret . '&issuer=' . $label . '&algorithm=SHA1&digits=6&period=30';
}
