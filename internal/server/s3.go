package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

// Keep the bucket in the path so the SDK uses the exact configured origin.
// The ZIP password stays local and only the encrypted ZIP is uploaded.
func (c S3Config) uploadBackup(ctx context.Context, archive string) error {
	if !c.Enabled {
		return nil
	}
	if err := c.validate(); err != nil {
		return err
	}
	transport, err := serviceClient(c.Endpoint)
	if err != nil {
		return err
	}
	defer transport.CloseIdleConnections()
	return c.uploadEncrypted(ctx, archive, transport)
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
		_, err := client.PutObject(ctx, &s3.PutObjectInput{
			Bucket: aws.String(c.Bucket), Key: aws.String(key), Body: z.file,
			ContentLength: aws.Int64(z.size), ContentType: aws.String("application/zip"),
		})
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
