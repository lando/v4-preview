<?php

namespace App\Message;

final readonly class TranscodeVideo
{
    public function __construct(public string $id) {}
}
