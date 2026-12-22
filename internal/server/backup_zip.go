package server

import (
	"bufio"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/yeka/zip"
)

type S3Config struct {
	Enabled                                                                   bool
	Region, Endpoint, AccessKeyID, SecretAccessKey, Bucket, Path, ZipPassword string
}

func (c S3Config) validate() error {
	if strings.TrimSpace(c.ZipPassword) == "" {
		return errors.New("dumpDatabase.s3Upload.zipPassword is required for AES-256 ZIP backups")
	}
	if c.Region == "" || c.Bucket == "" || c.Bucket == "." || c.Bucket == ".." || strings.ContainsAny(c.Bucket, "/\\") || c.AccessKeyID == "" || c.SecretAccessKey == "" || !validServiceURL(c.Endpoint) {
		return errors.New("invalid dumpDatabase.s3Upload settings: supply region, HTTPS endpoint, bucket and credentials")
	}
	for _, part := range strings.Split(c.Path, "/") {
		if part == ".." || part == "." {
			return errors.New("invalid S3 path")
		}
	}
	return nil
}

type encryptedZip struct {
	name string
	file *os.File
	size int64
}

// Only offer the completed, encrypted ZIP to the destination. The input is a
// compressed pg_dump file, so store it without a second compression pass.
func withEncryptedZip(ctx context.Context, archive, password string, consume func(encryptedZip) error) error {
	if strings.TrimSpace(password) == "" {
		return errors.New("empty ZIP password")
	}
	src, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer src.Close()
	st, err := src.Stat()
	if err != nil {
		return err
	}
	if !st.Mode().IsRegular() || st.Size() == 0 {
		return errors.New("invalid backup archive")
	}
	tmp, err := os.CreateTemp(filepath.Dir(archive), ".backup-*.zip")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	name := filepath.Base(archive)
	bw := bufio.NewWriterSize(tmp, 256<<10)
	z := zip.NewWriter(bw)
	h := &zip.FileHeader{Name: name, Method: zip.Store}
	h.SetModTime(st.ModTime().UTC())
	h.SetPassword(password)
	h.SetEncryptionMethod(zip.AES256Encryption)
	entry, err := z.CreateHeader(h)
	if err != nil {
		return err
	}
	buf := make([]byte, 128<<10)
	var n int64
	for n < st.Size() {
		if err = ctx.Err(); err != nil {
			return err
		}
		count, err := io.ReadFull(src, buf[:min(int64(len(buf)), st.Size()-n)])
		if err != nil {
			return err
		}
		written, err := entry.Write(buf[:count])
		if err != nil {
			return err
		}
		if written != count {
			return io.ErrShortWrite
		}
		n += int64(count)
	}
	if err = z.Close(); err != nil {
		return err
	}
	if err = bw.Flush(); err != nil {
		return err
	}
	size, err := tmp.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	if _, err = tmp.Seek(0, io.SeekStart); err != nil {
		return err
	}
	return consume(encryptedZip{name + ".zip", tmp, size})
}
