-- MySQL dump 10.13  Distrib 8.4.13, for Linux (x86_64)
--
-- Host: localhost    Database: matrix_default
-- ------------------------------------------------------
-- Server version	8.4.13

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!50503 SET NAMES utf8mb4 */;
/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;
/*!40103 SET TIME_ZONE='+00:00' */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;
/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;
SET @MYSQLDUMP_TEMP_LOG_BIN = @@SESSION.SQL_LOG_BIN;
SET @@SESSION.SQL_LOG_BIN= 0;

--
-- GTID state at the beginning of the backup 
--

SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ '7898f4bd-fdd2-11f1-a3e8-7e1901bba818:1-96';

--
-- Table structure for table `specimen`
--

DROP TABLE IF EXISTS `specimen`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `specimen` (
  `id` int NOT NULL,
  `v` varchar(240) DEFAULT 'default\n) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;\nafter' COMMENT 'column\n) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;\nafter',
  `t` text,
  `b` blob,
  `j` json DEFAULT NULL,
  `e` enum('enum\n) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;\nafter','other') DEFAULT NULL,
  `g` varchar(240) GENERATED ALWAYS AS (concat(`v`,_utf8mb4'generated\n) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;\nafter')) VIRTUAL,
  `col
) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;
a``b` int DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `v1` (`v`(20)) COMMENT 'index\n) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;\nafter',
  CONSTRAINT `specimen_chk_1` CHECK ((`v` <> _utf8mb4'check\n) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;\nafter'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='table\n/*!50003 SET sql_mode = 1 */ ;\nafter'
/*!50100 PARTITION BY RANGE (`id`)
(PARTITION p0 VALUES LESS THAN (10) COMMENT = 'partition
) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;
after' ENGINE = InnoDB,
 PARTITION p1 VALUES LESS THAN MAXVALUE ENGINE = InnoDB) */;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `specimen`
--

LOCK TABLES `specimen` WRITE;
/*!40000 ALTER TABLE `specimen` DISABLE KEYS */;
INSERT INTO `specimen` (`id`, `v`, `t`, `b`, `j`, `e`, `col
) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;
a``b`) VALUES (1,'row\n) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;\r\n/*!50003 SET sql_mode = \'NO_AUTO_CREATE_USER\' */ ;\n\r\\\'\0tail','row\n) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;\r\n/*!50003 SET sql_mode = \'NO_AUTO_CREATE_USER\' */ ;\n\r\\\'\0tail',_binary 'row\n) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;\r\n/*!50003 SET sql_mode = \'NO_AUTO_CREATE_USER\' */ ;\n\r\\\'\0tail','{\"k\": \"row\\n) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;\\r\\n/*!50003 SET sql_mode = \'NO_AUTO_CREATE_USER\' */ ;\\n\\r\\\\\'\\u0000tail\"}',NULL,NULL),(2,'simple','simple',_binary 'simple','{}',NULL,NULL);
/*!40000 ALTER TABLE `specimen` ENABLE KEYS */;
UNLOCK TABLES;
ALTER DATABASE `matrix_default` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci ;
/*!50003 SET @saved_cs_client      = @@character_set_client */ ;
/*!50003 SET @saved_cs_results     = @@character_set_results */ ;
/*!50003 SET @saved_col_connection = @@collation_connection */ ;
/*!50003 SET character_set_client  = utf8mb4 */ ;
/*!50003 SET character_set_results = utf8mb4 */ ;
/*!50003 SET collation_connection  = utf8mb4_0900_ai_ci */ ;
/*!50003 SET @saved_sql_mode       = @@sql_mode */ ;
/*!50003 SET sql_mode              = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION' */ ;
DELIMITER ;;
/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER `tr` BEFORE INSERT ON `specimen` FOR EACH ROW BEGIN
 SET NEW.t=CONCAT(NEW.t,'a ;;
DELIMITER ;
b');
END */;;
DELIMITER ;
/*!50003 SET sql_mode              = @saved_sql_mode */ ;
/*!50003 SET character_set_client  = @saved_cs_client */ ;
/*!50003 SET character_set_results = @saved_cs_results */ ;
/*!50003 SET collation_connection  = @saved_col_connection */ ;
ALTER DATABASE `matrix_default` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci ;

--
-- Temporary view structure for view `v`
--

DROP TABLE IF EXISTS `v`;
/*!50001 DROP VIEW IF EXISTS `v`*/;
SET @saved_cs_client     = @@character_set_client;
/*!50503 SET character_set_client = utf8mb4 */;
/*!50001 CREATE VIEW `v` AS SELECT 
 1 AS `id`,
 1 AS `sample`*/;
SET character_set_client = @saved_cs_client;

--
-- Final view structure for view `v`
--

/*!50001 DROP VIEW IF EXISTS `v`*/;
/*!50001 SET @saved_cs_client          = @@character_set_client */;
/*!50001 SET @saved_cs_results         = @@character_set_results */;
/*!50001 SET @saved_col_connection     = @@collation_connection */;
/*!50001 SET character_set_client      = utf8mb4 */;
/*!50001 SET character_set_results     = utf8mb4 */;
/*!50001 SET collation_connection      = utf8mb4_0900_ai_ci */;
/*!50001 CREATE ALGORITHM=UNDEFINED */
/*!50013 DEFINER=`root`@`localhost` SQL SECURITY DEFINER */
/*!50001 VIEW `v` AS select `specimen`.`id` AS `id`,'view\n) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;\nafter' AS `sample` from `specimen` where (`specimen`.`id` >= 1) */;
/*!50001 SET character_set_client      = @saved_cs_client */;
/*!50001 SET character_set_results     = @saved_cs_results */;
/*!50001 SET collation_connection      = @saved_col_connection */;
SET @@SESSION.SQL_LOG_BIN = @MYSQLDUMP_TEMP_LOG_BIN;
/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;

/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;

-- Dump completed on 2026-12-22  6:44:04
