-- MySQL dump 10.13  Distrib 8.4.3, for Linux (x86_64)
--
-- Host: db.example.com    Database: production
-- ------------------------------------------------------
/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!50503 SET NAMES utf8mb4 */;

DROP TABLE IF EXISTS `stock`;
CREATE TABLE `stock` (
  `id` int NOT NULL,
  `label` varchar(99) DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
INSERT INTO `stock` VALUES (1,'ALTER DATABASE `production` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin ;');
ALTER DATABASE `production` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci ;
DELIMITER ;;
/*!50003 CREATE*/ /*!50017 DEFINER=`produser`@`%`*/ /*!50003 TRIGGER `stock_label` BEFORE INSERT ON `stock` FOR EACH ROW BEGIN
  /* it's trimmed first */
  SET NEW.label = TRIM(NEW.label);
  /* then marked */
  SET NEW.label = CONCAT(NEW.label, '!');
END */;;
DELIMITER ;
ALTER DATABASE `production` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci ;
/*!50003 DROP PROCEDURE IF EXISTS `stock_count` */;
ALTER DATABASE `production` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci ;
DELIMITER ;;
CREATE DEFINER=`produser`@`%` PROCEDURE `stock_count`()
BEGIN
  SELECT COUNT(*) FROM stock;
END ;;
DELIMITER ;
ALTER DATABASE `production` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci ;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;

-- Dump completed on 2026-12-20 10:00:00
