<?xml version="1.0" encoding="utf-8"?>
<xsl:stylesheet version="1.0" 
                xmlns:xsl="http://www.w3.org/1999/XSL/Transform"
                xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"
                xmlns:podcast="https://podcastindex.org/namespace/1.0"
                xmlns:content="http://purl.org/rss/1.0/modules/content/"
                exclude-result-prefixes="itunes podcast content">
  <xsl:output method="html" version="1.0" encoding="UTF-8" indent="yes" doctype-system="about:legacy-compat"/>
  
  <xsl:template match="/">
    <html xmlns="http://www.w3.org/1999/xhtml" lang="en">
      <head>
        <title><xsl:value-of select="/rss/channel/title"/> - RSS Feed</title>
        <meta charset="UTF-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <style>
          * { box-sizing: border-box; }
          body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
            line-height: 1.6;
            color: #333;
            background: #f5f5f5;
            margin: 0;
            padding: 20px;
          }
          .container {
            max-width: 900px;
            margin: 0 auto;
            background: white;
            border-radius: 8px;
            box-shadow: 0 2px 8px rgba(0,0,0,0.1);
            overflow: hidden;
          }
          .header {
            background: linear-gradient(135deg, #1e3a5f 0%, #2c5282 100%);
            color: white;
            padding: 40px;
            text-align: center;
          }
          .header h1 {
            margin: 0 0 10px 0;
            font-size: 2em;
          }
          .header p {
            margin: 0;
            opacity: 0.9;
          }
          .info {
            padding: 30px;
            background: #f8f9fa;
            border-bottom: 1px solid #dee2e6;
          }
          .info-banner {
            background: #fff3cd;
            border: 1px solid #ffc107;
            border-radius: 6px;
            padding: 15px;
            margin-bottom: 20px;
          }
          .info-banner strong {
            color: #856404;
          }
          .feed-url {
            background: white;
            border: 1px solid #dee2e6;
            border-radius: 4px;
            padding: 10px;
            font-family: monospace;
            font-size: 14px;
            word-break: break-all;
            margin-top: 10px;
          }
          .metadata {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
            gap: 15px;
            margin-top: 20px;
          }
          .metadata-item {
            background: white;
            padding: 12px;
            border-radius: 4px;
            border: 1px solid #dee2e6;
          }
          .metadata-label {
            font-size: 12px;
            color: #6c757d;
            text-transform: uppercase;
            letter-spacing: 0.5px;
            margin-bottom: 5px;
          }
          .metadata-value {
            font-weight: 600;
            color: #1e3a5f;
          }
          .episodes {
            padding: 30px;
          }
          .episodes h2 {
            color: #1e3a5f;
            margin-top: 0;
          }
          .episode {
            border-bottom: 1px solid #dee2e6;
            padding: 20px 0;
          }
          .episode:last-child {
            border-bottom: none;
          }
          .episode h3 {
            margin: 0 0 10px 0;
            color: #1e3a5f;
          }
          .episode-meta {
            font-size: 14px;
            color: #6c757d;
            margin-bottom: 10px;
          }
          .episode-description {
            margin: 15px 0;
            line-height: 1.7;
          }
          .badge {
            display: inline-block;
            padding: 4px 8px;
            font-size: 12px;
            border-radius: 4px;
            margin-right: 8px;
          }
          .badge-audio {
            background: #d1ecf1;
            color: #0c5460;
          }
          .badge-transcript {
            background: #d4edda;
            color: #155724;
          }
          a { color: #1e3a5f; text-decoration: none; }
          a:hover { text-decoration: underline; }
          @media (max-width: 600px) {
            body { padding: 10px; }
            .header, .info, .episodes { padding: 20px; }
          }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1><xsl:value-of select="/rss/channel/title"/></h1>
            <p><xsl:value-of select="/rss/channel/description"/></p>
          </div>
          
          <div class="info">
            <div class="info-banner">
              <strong>📡 This is an RSS Feed</strong><br/>
              Subscribe to this feed in your podcast app to receive new episodes automatically.
            </div>
            
            <div class="feed-url">
              <xsl:value-of select="/rss/channel/link"/>
            </div>
            
            <div class="metadata">
              <div class="metadata-item">
                <div class="metadata-label">Author</div>
                <div class="metadata-value">
                  <xsl:value-of select="/rss/channel/itunes:author"/>
                </div>
              </div>
              
              <div class="metadata-item">
                <div class="metadata-label">Language</div>
                <div class="metadata-value">
                  <xsl:value-of select="/rss/channel/language"/>
                </div>
              </div>
              
              <xsl:if test="/rss/channel/podcast:guid">
                <div class="metadata-item">
                  <div class="metadata-label">Podcast GUID</div>
                  <div class="metadata-value" style="font-family: monospace; font-size: 12px;">
                    <xsl:value-of select="/rss/channel/podcast:guid"/>
                  </div>
                </div>
              </xsl:if>
              
              <div class="metadata-item">
                <div class="metadata-label">Total Episodes</div>
                <div class="metadata-value">
                  <xsl:value-of select="count(/rss/channel/item)"/>
                </div>
              </div>
            </div>
          </div>
          
          <div class="episodes">
            <h2>Recent Episodes</h2>
            <xsl:for-each select="/rss/channel/item">
              <div class="episode">
                <h3><xsl:value-of select="title"/></h3>
                <div class="episode-meta">
                  <xsl:value-of select="pubDate"/>
                  
                  <xsl:if test="enclosure">
                    <span class="badge badge-audio">🎵 Audio</span>
                  </xsl:if>
                  
                  <xsl:if test="podcast:transcript">
                    <span class="badge badge-transcript">📝 Transcript</span>
                  </xsl:if>
                  
                  <xsl:if test="itunes:duration">
                    · <xsl:value-of select="itunes:duration"/>
                  </xsl:if>
                </div>
                
                <div class="episode-description">
                  <xsl:value-of select="description" disable-output-escaping="yes"/>
                </div>
                
                <xsl:if test="link">
                  <a href="{link}">View Episode →</a>
                </xsl:if>
              </div>
            </xsl:for-each>
          </div>
        </div>
      </body>
    </html>
  </xsl:template>
</xsl:stylesheet>
