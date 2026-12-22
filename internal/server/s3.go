package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
)

var errBackupCleanup = errors.New("S3 backup uploaded but local archive cleanup failed")

// Keep the bucket in the path so the SDK uses the exact configured origin.
// The ZIP password stays local and only the encrypted ZIP is uploaded.
// Remove the staging archive only after S3 confirms the upload succeeded.
func (c S3Config) uploadBackup(ctx context.Context, archive string) error {
	if !c.Enabled {
		return errors.New("S3 backup upload is disabled")
	}
	if err := c.validate(); err != nil {
		return err
	}
	transport, err := serviceClient(c.Endpoint)
	if err != nil {
		return err
	}
	defer transport.CloseIdleConnections()
	if err := c.uploadEncrypted(ctx, archive, transport); err != nil {
		return err
	}
	if err := os.Remove(archive); err != nil {
		return fmt.Errorf("%w: %w", errBackupCleanup, err)
	}
	return nil
}

func (c S3Config) uploadEncrypted(ctx context.Context, archive string, transport *http.Client) error {
	ctx, cancel := context.WithTimeout(ctx, time.Hour)
	defer cancel()
	return withEncryptedZip(ctx, archive, c.ZipPassword, func(z encryptedZip) error {
		key := z.name
		if prefix := strings.Trim(c.Path, "/"); prefix != "" {
			key = prefix + "/" + key
		}
		client := s3.New(s3.Options{
			Region: c.Region, BaseEndpoint: aws.String(c.Endpoint), UsePathStyle: true,
			Credentials:                credentials.NewStaticCredentialsProvider(c.AccessKeyID, c.SecretAccessKey, ""),
			HTTPClient:                 transport,
			RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired,
		})
		err := uploadZip(ctx, client, c.Bucket, key, z)
		if err != nil {
			var status interface{ HTTPStatusCode() int }
			if errors.As(err, &status) {
				return fmt.Errorf("encrypted S3 backup failed (HTTP %d), local archive retained", status.HTTPStatusCode())
			}
			return errors.New("encrypted S3 backup failed, local archive retained")
		}
		return nil
	})
}

func uploadZip(ctx context.Context, client *s3.Client, bucket, key string, z encryptedZip) (err error) {
	const partSize = 16 << 20
	contentType := aws.String("application/zip")
	if z.size <= partSize {
		_, err = client.PutObject(ctx, &s3.PutObjectInput{Bucket: &bucket, Key: &key, Body: z.file, ContentLength: &z.size, ContentType: contentType})
		return err
	}
	// Keep the part count within S3's limit even for large archives.
	size := max(int64(partSize), (z.size+9999)/10000)
	upload, err := client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{Bucket: &bucket, Key: &key, ContentType: contentType})
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
			defer cancel()
			_, _ = client.AbortMultipartUpload(cleanup, &s3.AbortMultipartUploadInput{Bucket: &bucket, Key: &key, UploadId: upload.UploadId})
		}
	}()
	var parts []types.CompletedPart
	for offset := int64(0); offset < z.size; offset += size {
		n := min(size, z.size-offset)
		number := int32(len(parts) + 1)
		part, err := client.UploadPart(ctx, &s3.UploadPartInput{Bucket: &bucket, Key: &key, UploadId: upload.UploadId, PartNumber: &number, ContentLength: &n, Body: io.NewSectionReader(z.file, offset, n)})
		if err != nil {
			return err
		}
		parts = append(parts, types.CompletedPart{PartNumber: &number, ETag: part.ETag})
	}
	_, err = client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{Bucket: &bucket, Key: &key, UploadId: upload.UploadId, MultipartUpload: &types.CompletedMultipartUpload{Parts: parts}})
	return err
}
