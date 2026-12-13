package server

import (
	"context"
	"errors"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/metric"
	metricsdk "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	tracesdk "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
	"net/url"
	"os"
	"strings"
	"time"
)

type telemetryConfig struct {
	Enabled, Traces, Metrics       bool
	ServiceName, Endpoint, Headers string
	MetricsIntervalMs              int
}
type telemetry struct {
	tp       *tracesdk.TracerProvider
	mp       *metricsdk.MeterProvider
	duration metric.Float64Histogram
}

func (s *Server) setupTelemetry() error {
	c := s.C.Otel
	if v := os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT"); v != "" {
		c.Endpoint = v
		c.Enabled = true
	}
	if !c.Enabled && os.Getenv("OTEL_ENABLED") != "true" && os.Getenv("OTEL_ENABLED") != "1" {
		return nil
	}
	if v := os.Getenv("OTEL_SERVICE_NAME"); v != "" {
		c.ServiceName = v
	}
	if v := os.Getenv("OTEL_EXPORTER_OTLP_HEADERS"); v != "" {
		c.Headers = v
	}
	base := strings.TrimRight(c.Endpoint, "/")
	u, e := url.Parse(base)
	if e != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Scheme != "https" && u.Scheme != "http" {
		return errors.New("invalid OTLP endpoint")
	}
	h := map[string]string{}
	for _, part := range strings.Split(c.Headers, ",") {
		if k, v, ok := strings.Cut(strings.TrimSpace(part), "="); ok && k != "" {
			h[k] = v
		}
	}
	r := resource.NewSchemaless(attribute.String("service.name", c.ServiceName), attribute.String("service.version", Commit))
	if c.Traces {
		exp, e := otlptracehttp.New(s.ctx, otlptracehttp.WithEndpointURL(base+"/v1/traces"), otlptracehttp.WithHeaders(h))
		if e != nil {
			return e
		}
		s.telemetry.tp = tracesdk.NewTracerProvider(tracesdk.WithResource(r), tracesdk.WithBatcher(exp))
	}
	if c.Metrics {
		exp, e := otlpmetrichttp.New(s.ctx, otlpmetrichttp.WithEndpointURL(base+"/v1/metrics"), otlpmetrichttp.WithHeaders(h))
		if e != nil {
			return e
		}
		reader := metricsdk.NewPeriodicReader(exp, metricsdk.WithInterval(time.Duration(max(1000, c.MetricsIntervalMs))*time.Millisecond))
		s.telemetry.mp = metricsdk.NewMeterProvider(metricsdk.WithResource(r), metricsdk.WithReader(reader))
		s.telemetry.duration, e = s.telemetry.mp.Meter("bsb").Float64Histogram("http.server.request.duration", metric.WithUnit("s"))
		if e != nil {
			return e
		}
	}
	return nil
}

// Route names only. Query parameters, IPs, auth headers and request bodies stay local.
func (t *telemetry) begin(ctx context.Context, name string, start time.Time) (context.Context, func()) {
	switch name {
	case "mirror", "skipsegments", "videolabels", "viewedvideosponsortime", "voteonsponsortime", "portvideo", "userstats", "userinfo", "overview", "leaderboard", "communitystats", "contributionstats", "cidreplacement", "status", "ready":
	default:
		name = "other"
	}
	attr := attribute.String("http.route", "/api/"+name)
	var span trace.Span
	if t.tp != nil {
		ctx, span = t.tp.Tracer("bsb").Start(ctx, name, trace.WithSpanKind(trace.SpanKindServer), trace.WithAttributes(attr))
	}
	return ctx, func() {
		if span != nil {
			span.End()
		}
		if t.duration != nil {
			t.duration.Record(ctx, time.Since(start).Seconds(), metric.WithAttributes(attr))
		}
	}
}
func (t *telemetry) close() {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if t.tp != nil {
		_ = t.tp.Shutdown(ctx)
	}
	if t.mp != nil {
		_ = t.mp.Shutdown(ctx)
	}
}
