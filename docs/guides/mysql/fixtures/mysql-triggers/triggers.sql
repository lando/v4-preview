CREATE TABLE accounts (
  id INT PRIMARY KEY,
  name VARCHAR(64) NOT NULL
);

CREATE TABLE audit (
  id INT AUTO_INCREMENT PRIMARY KEY,
  account_id INT NOT NULL,
  action VARCHAR(32) NOT NULL
);

DELIMITER //
CREATE TRIGGER accounts_after_insert
AFTER INSERT ON accounts
FOR EACH ROW
BEGIN
  INSERT INTO audit (account_id, action) VALUES (NEW.id, 'inserted');
END//
CREATE FUNCTION account_label(account_name VARCHAR(64)) RETURNS VARCHAR(96)
NOT DETERMINISTIC
BEGIN
  RETURN CONCAT('account:', account_name);
END//
DELIMITER ;

INSERT INTO accounts (id, name) VALUES (1, 'ada');
