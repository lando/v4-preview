<?php

namespace App\Controller;

use App\Entity\Video;
use App\Message\TranscodeVideo;
use Doctrine\ORM\EntityManagerInterface;
use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\DependencyInjection\Attribute\Autowire;
use Symfony\Component\HttpFoundation\File\UploadedFile;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Messenger\MessageBusInterface;
use Symfony\Component\Routing\Attribute\Route;

final class VideoController extends AbstractController
{
    #[Route('/videos', methods: 'POST')]
    public function upload(
        Request $request,
        EntityManagerInterface $db,
        MessageBusInterface $bus,
        #[Autowire('%kernel.project_dir%/var/videos')] string $dir,
    ): JsonResponse {
        $file = $request->files->get('video');
        if (!$file instanceof UploadedFile) {
            return $this->json(['error' => 'Send the clip as "video".'], 400);
        }
        if (!$file->isValid()) {
            return $this->json(['error' => $file->getErrorMessage()], 400);
        }

        $video = new Video();
        $file->move("$dir/$video->id", 'upload');
        $db->wrapInTransaction(function () use ($db, $bus, $video): void {
            $db->persist($video);
            $bus->dispatch(new TranscodeVideo($video->id));
        });

        return $this->json($video, 202);
    }

    #[Route('/videos/{id}', methods: 'GET')]
    public function status(Video $video): JsonResponse
    {
        return $this->json($video);
    }
}
