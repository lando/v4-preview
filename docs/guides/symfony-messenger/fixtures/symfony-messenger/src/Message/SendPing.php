<?php

namespace App\Message;

final class SendPing
{
    public function __construct(public readonly string $text) {}
}
