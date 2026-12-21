-- MySQL dump 10.13  Distrib 8.4.3, for Linux (x86_64)
--
-- Host: db.example.com    Database: shop
-- ------------------------------------------------------
SET @MYSQLDUMP_TEMP_LOG_BIN = @@SESSION.SQL_LOG_BIN;
SET @@SESSION.SQL_LOG_BIN= 0;

--
-- GTID state at the beginning of the backup 
--

SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ '3e11fa47-71ca-11e1-9e33-c80aa9429562:1-5,
c0a80001-1111-2222-3333-444455556666:1-9';
DROP TABLE IF EXISTS `orders`;
CREATE TABLE `orders` (`id` int NOT NULL, `total` int NOT NULL, PRIMARY KEY (`id`));
INSERT INTO `orders` VALUES (1,10),(2,32);
DROP VIEW IF EXISTS `order_totals`;
/*!50001 CREATE ALGORITHM=UNDEFINED */
/*!50013 DEFINER=`produser`@`%` SQL SECURITY DEFINER */
/*!50001 VIEW `order_totals` AS select sum(`orders`.`total`) AS `total` from `orders` */;
DROP PROCEDURE IF EXISTS `order_count`;
DELIMITER ;;
CREATE DEFINER=`produser`@`%` PROCEDURE `order_count`()
BEGIN
  SELECT COUNT(*) FROM `orders`;
END ;;
DELIMITER ;
SET @@SESSION.SQL_LOG_BIN = @MYSQLDUMP_TEMP_LOG_BIN;

-- Dump completed on 2026-12-20 10:00:00
