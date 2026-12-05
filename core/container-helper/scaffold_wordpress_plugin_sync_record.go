package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

const wordpressPluginAdminPasswordAlphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"

// wordpressPluginSyncRecord is the managed site a sync last applied. The
// completion marker holds it, so "complete" always names what was applied.
type wordpressPluginSyncRecord struct {
	Version        int                           `json:"version"`
	WordPress      string                        `json:"wordpress"`
	URL            string                        `json:"url"`
	Database       wordpressPluginDatabaseRecord `json:"database"`
	Admin          wordpressPluginAdminRecord    `json:"admin"`
	ComposerDigest string                        `json:"composerDigest,omitempty"`
}

type wordpressPluginDatabaseRecord struct {
	Name     string `json:"name"`
	User     string `json:"user"`
	Password string `json:"password"`
	Host     string `json:"host"`
	Identity string `json:"identity"`
}

type wordpressPluginAdminRecord struct {
	User     string `json:"user"`
	Email    string `json:"email"`
	Password string `json:"password"`
}

func (record wordpressPluginSyncRecord) valid() bool {
	return record.Version == 1 &&
		record.WordPress != "" &&
		record.URL != "" &&
		record.Database.Name != "" &&
		record.Database.User != "" &&
		record.Database.Host != "" &&
		record.Database.Identity != "" &&
		record.Admin.User != "" &&
		record.Admin.Email != "" &&
		record.Admin.Password != ""
}

func (record wordpressPluginSyncRecord) sameDatabase(other wordpressPluginDatabaseRecord) bool {
	return record.Database == other
}

func (record wordpressPluginSyncRecord) hasPendingAdmin() bool {
	return record.Admin.Password != "" && record.WordPress == ""
}

func saveWordpressPluginPendingAdmin(marker string, admin wordpressPluginAdminRecord) error {
	// An admin-only record is not valid(), so a kill before or after install
	// cannot take the up-to-date fast path. Retry reuses this password even
	// when wp core install never ran.
	return wordpressPluginSyncRecord{Admin: admin}.save(marker)
}

func (o wordpressPluginOptions) desiredDatabase() wordpressPluginDatabaseRecord {
	return wordpressPluginDatabaseRecord{
		Name:     o.dbName,
		User:     o.dbUser,
		Password: o.dbPass,
		Host:     o.dbHost,
		Identity: o.dbIdentity,
	}
}

func (o wordpressPluginOptions) desiredAdmin(previous wordpressPluginSyncRecord) (wordpressPluginAdminRecord, error) {
	admin := previous.Admin
	if admin.User == "" {
		admin.User = wordpressPluginAdminUser
	}
	if admin.Email == "" {
		admin.Email = wordpressPluginAdminEmail(o.siteURL)
	}
	if admin.Password == "" {
		password, err := generateWordpressPluginAdminPassword(o.password)
		if err != nil {
			return wordpressPluginAdminRecord{}, err
		}
		admin.Password = password
	}
	return admin, nil
}

func generateWordpressPluginAdminPassword(override string) (string, error) {
	if override != "" {
		return override, nil
	}
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	alphabet := wordpressPluginAdminPasswordAlphabet
	out := make([]byte, len(buf))
	for i, b := range buf {
		out[i] = alphabet[int(b)%len(alphabet)]
	}
	return string(out), nil
}

func wordpressPluginComposerDigest(mount string) string {
	var payload []byte
	for _, name := range []string{"composer.json", "composer.lock"} {
		data, err := os.ReadFile(filepath.Join(mount, name))
		if err != nil {
			continue
		}
		payload = append(payload, data...)
	}
	if len(payload) == 0 {
		return ""
	}
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

func loadWordpressPluginSyncRecord(marker string) wordpressPluginSyncRecord {
	info, err := os.Lstat(marker)
	if err != nil || !info.Mode().IsRegular() {
		return wordpressPluginSyncRecord{}
	}
	data, err := os.ReadFile(marker)
	var record wordpressPluginSyncRecord
	if err != nil || json.Unmarshal(data, &record) != nil {
		return wordpressPluginSyncRecord{}
	}
	return record
}

func (record wordpressPluginSyncRecord) save(marker string) error {
	dir := filepath.Dir(marker)
	file, err := os.CreateTemp(dir, filepath.Base(marker)+".tmp.")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if err := json.NewEncoder(file).Encode(record); err != nil {
		return errors.Join(err, file.Close())
	}
	if err := file.Sync(); err != nil {
		return errors.Join(err, file.Close())
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(file.Name(), marker); err != nil {
		return err
	}
	syncDir(dir)
	return nil
}
