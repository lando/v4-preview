<?php
declare(strict_types=1);

$base = __DIR__ . '/var';
header('Content-Type: application/json');

function respond(int $code, array $body): never
{
    http_response_code($code);
    echo json_encode($body, JSON_UNESCAPED_SLASHES), "\n";
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET') {
    $id = (string) ($_GET['id'] ?? '');
    $file = $base . '/jobs/' . $id . '.json';
    if (!preg_match('/^[a-f0-9]{12}$/', $id) || !is_file($file)) {
        respond(404, ['error' => 'not found']);
    }
    echo file_get_contents($file);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    respond(405, ['error' => 'method not allowed']);
}

$file = $_FILES['video'] ?? null;
if ($file === null || $file['error'] !== UPLOAD_ERR_OK) {
    respond(400, ['error' => 'upload failed', 'code' => $file['error'] ?? UPLOAD_ERR_NO_FILE]);
}

foreach (['uploads', 'jobs', 'outputs'] as $dir) {
    if (!is_dir("$base/$dir") && !mkdir("$base/$dir", 0775, true) && !is_dir("$base/$dir")) {
        respond(500, ['error' => "cannot create var/$dir"]);
    }
}

$id = bin2hex(random_bytes(6));
$extension = strtolower(pathinfo($file['name'], PATHINFO_EXTENSION));
$extension = preg_match('/^[a-z0-9]{1,5}$/', $extension) ? $extension : 'bin';
$source = "var/uploads/$id.$extension";
if (!move_uploaded_file($file['tmp_name'], __DIR__ . "/$source")) {
    respond(500, ['error' => 'cannot store upload']);
}

$job = ['id' => $id, 'status' => 'queued', 'source' => $source];
file_put_contents("$base/jobs/$id.json", json_encode($job, JSON_UNESCAPED_SLASHES) . "\n", LOCK_EX);
respond(202, ['id' => $id, 'status' => 'queued']);
