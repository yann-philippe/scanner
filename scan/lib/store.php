<?php
/**
 * FLOWIM Scan - stockage : index des documents, jetons cloud, rate limit (fichiers verrouillés)
 */
declare(strict_types=1);

if (!defined('FLOWIM_SCAN')) { http_response_code(403); exit; }

/** Exécute $fn sous verrou exclusif nommé. */
function with_lock(string $name, callable $fn)
{
    $lf = fopen(data_dir('locks') . '/' . $name . '.lock', 'c');
    if (!$lf) throw new RuntimeException('lock');
    flock($lf, LOCK_EX);
    try {
        return $fn();
    } finally {
        flock($lf, LOCK_UN);
        fclose($lf);
    }
}

function sealed_json_read(string $file): array
{
    if (!is_file($file)) return [];
    $raw = file_get_contents($file);
    $plain = $raw === false ? null : open_string($raw);
    if ($plain === null) return [];
    $d = json_decode($plain, true);
    return is_array($d) ? $d : [];
}

function sealed_json_write(string $file, array $data): void
{
    $tmp = $file . '.' . bin2hex(random_bytes(4)) . '.tmp';
    file_put_contents($tmp, seal_string(json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)));
    @chmod($tmp, 0600);
    rename($tmp, $file);
}

/* --------------------------------------------------------- index documents */

function idx_file(): string { return data_dir() . '/index.enc'; }

function idx_load(): array
{
    return with_lock('index', fn() => sealed_json_read(idx_file()));
}

function idx_update(callable $fn): array
{
    return with_lock('index', function () use ($fn) {
        $idx = sealed_json_read(idx_file());
        $idx = $fn($idx);
        sealed_json_write(idx_file(), $idx);
        return $idx;
    });
}

function valid_doc_id(string $id): bool
{
    return (bool)preg_match('/^[a-f0-9]{24}$/', $id);
}

function doc_path(array $e): string
{
    return output_dir() . '/' . basename((string)$e['file']);
}

function thumb_path(string $id): string
{
    return data_dir('thumbs') . '/' . $id . '.enc';
}

function doc_delete_file(array $e): void
{
    if (!empty($e['id']) && valid_doc_id((string)$e['id'])) @unlink(thumb_path((string)$e['id']));
    $p = doc_path($e);
    if (is_file($p)) {
        // écrasement avant suppression (limité, best effort)
        $size = filesize($p);
        if ($size !== false && $size < 200 * 1048576) {
            $fh = @fopen($p, 'r+b');
            if ($fh) {
                $left = $size;
                while ($left > 0) { $n = min(65536, $left); fwrite($fh, random_bytes($n)); $left -= $n; }
                fflush($fh);
                fclose($fh);
            }
        }
        @unlink($p);
    }
}

/** Retourne le chemin d'un PDF en clair (temporaire si chiffré) + flag "à supprimer". */
function doc_plain_path(array $e): array
{
    $p = doc_path($e);
    if (!is_file($p)) return [null, false];
    if (!empty($e['enc'])) {
        $tmp = open_file_to_temp($p);
        return [$tmp, true];
    }
    return [$p, false];
}

/* -------------------------------------------------------------- jetons */

function tokens_file(): string { return data_dir() . '/tokens.enc'; }

function tokens_get(string $provider): array
{
    $t = with_lock('tokens', fn() => sealed_json_read(tokens_file()));
    return is_array($t[$provider] ?? null) ? $t[$provider] : [];
}

function tokens_set(string $provider, ?array $data): void
{
    with_lock('tokens', function () use ($provider, $data) {
        $t = sealed_json_read(tokens_file());
        if ($data === null) unset($t[$provider]); else $t[$provider] = $data;
        sealed_json_write(tokens_file(), $t);
    });
}

/* ---------------------------------------------------------- rate limit */

function rl_file(): string { return data_dir() . '/ratelimit.enc'; }

function rl_load(): array
{
    return with_lock('rl', fn() => sealed_json_read(rl_file()));
}

function rl_update(callable $fn): void
{
    with_lock('rl', function () use ($fn) {
        sealed_json_write(rl_file(), $fn(sealed_json_read(rl_file())));
    });
}
