<?php

namespace App\Entity;

use Doctrine\ORM\Mapping as ORM;

#[ORM\Entity]
class Video
{
    #[ORM\Id, ORM\Column(length: 12)]
    public readonly string $id;

    #[ORM\Column(length: 10)]
    public string $status = 'queued';

    public function __construct()
    {
        $this->id = bin2hex(random_bytes(6));
    }
}
