/*M!999999\- enable the sandbox mode */ 
-- MariaDB dump 10.19  Distrib 11.8.3-MariaDB, for debian-linux-gnu (x86_64)
--
-- Host: db.example.com    Database: shop
-- ------------------------------------------------------
/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET NAMES utf8mb4 */;

DROP TABLE IF EXISTS `notes`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8mb4 */;
CREATE TABLE `notes` (
  `id` int(11) NOT NULL,
  `title` varchar(20) NOT NULL,
  `body` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_nopad_ai_ci NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

LOCK TABLES `notes` WRITE;
INSERT INTO `notes` VALUES (1,'Lando','it\'s\n) COLLATE=utf8mb4_uca1400_ai_ci;');
UNLOCK TABLES;
/*!50003 DROP FUNCTION IF EXISTS `same` */;
DELIMITER ;;
CREATE FUNCTION `same`(p varchar(20)) RETURNS varchar(20) CHARSET utf8mb4 COLLATE utf8mb4_uca1400_ai_ci
    NO SQL
RETURN p ;;
DELIMITER ;
/*!50003 DROP PROCEDURE IF EXISTS `titled` */;
DELIMITER ;;
CREATE PROCEDURE `titled`(p varchar(20))
SELECT COUNT(*) FROM notes WHERE title = p ;;
DELIMITER ;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;

-- Dump completed on 2026-12-20 10:00:00
