/*M!999999\- enable the sandbox mode */ 
-- MariaDB dump 10.19  Distrib 11.4.14-MariaDB, for debian-linux-gnu (x86_64)
--
-- Host: db.example.com    Database: shop
-- ------------------------------------------------------
/*!50003 SET sql_mode              = 'PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,ORACLE,NO_KEY_OPTIONS,NO_TABLE_OPTIONS,NO_FIELD_OPTIONS,NO_AUTO_CREATE_USER,SIMULTANEOUS_ASSIGNMENT' */ ;
DELIMITER ;;
CREATE DEFINER="produser"@"%" PROCEDURE "greet"("who" IN varchar(9))
AS
BEGIN
  SELECT 'hello ' || who;
END ;;
DELIMITER ;

-- Dump completed on 2026-12-20 10:00:00
