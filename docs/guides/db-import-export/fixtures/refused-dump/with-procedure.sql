-- MySQL dump 10.13  Distrib 8.4.3, for Linux (x86_64)
--
-- Host: db.example.com    Database: shop
-- ------------------------------------------------------
/*!50503 SET NAMES utf8mb4 */;
DROP TABLE IF EXISTS `people`;
CREATE TABLE `people` (
  `name` varchar(20) DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT INTO `people` VALUES ('Ada');
/*!50003 DROP PROCEDURE IF EXISTS `find_person` */;
DELIMITER ;;
CREATE DEFINER=`produser`@`%` PROCEDURE `find_person`(p varchar(20))
SELECT COUNT(*) FROM people WHERE name = p ;;
DELIMITER ;

-- Dump completed on 2026-12-20 10:00:00
