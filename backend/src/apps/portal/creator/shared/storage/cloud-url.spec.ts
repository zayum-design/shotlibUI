import {
  buildOssPublicUrl,
  isCloudAssetUrl,
  isCustomDomainUrl,
  normalizeCloudBaseUrl,
} from './cloud-url';

describe('normalizeCloudBaseUrl', () => {
  it('空值返回空串（表示未配置）', () => {
    expect(normalizeCloudBaseUrl('')).toBe('');
    expect(normalizeCloudBaseUrl(undefined)).toBe('');
    expect(normalizeCloudBaseUrl('   ')).toBe('');
  });

  it('缺协议时补 https://', () => {
    expect(normalizeCloudBaseUrl('cdn.example.com')).toBe(
      'https://cdn.example.com',
    );
  });

  it('去掉末尾斜杠与首尾空白', () => {
    expect(normalizeCloudBaseUrl('  https://cdn.example.com/  ')).toBe(
      'https://cdn.example.com',
    );
    expect(normalizeCloudBaseUrl('https://cdn.example.com///')).toBe(
      'https://cdn.example.com',
    );
  });

  it('保留自定义协议', () => {
    expect(normalizeCloudBaseUrl('http://cdn.example.com')).toBe(
      'http://cdn.example.com',
    );
  });
});

describe('buildOssPublicUrl', () => {
  const base = { bucket: 'my-bucket', region: 'oss-cn-beijing' };

  it('未配置自定义域名时使用默认 bucket 域名', () => {
    expect(buildOssPublicUrl(base, 'uploads/a.png')).toBe(
      'https://my-bucket.oss-cn-beijing.aliyuncs.com/uploads/a.png',
    );
  });

  it('配置自定义域名后所有地址改用自定义域名', () => {
    expect(
      buildOssPublicUrl(
        { ...base, customDomain: 'cdn.example.com' },
        'uploads/a.png',
      ),
    ).toBe('https://cdn.example.com/uploads/a.png');
  });

  it('自定义域名优先于 endpoint', () => {
    expect(
      buildOssPublicUrl(
        {
          ...base,
          endpoint: 'https://oss-cn-beijing-internal.aliyuncs.com',
          customDomain: 'https://cdn.example.com/',
        },
        'uploads/a.png',
      ),
    ).toBe('https://cdn.example.com/uploads/a.png');
  });

  it('未配置自定义域名时 endpoint 次于默认域名', () => {
    expect(
      buildOssPublicUrl(
        { ...base, endpoint: 'https://oss-cn-beijing-internal.aliyuncs.com' },
        'uploads/a.png',
      ),
    ).toBe('https://oss-cn-beijing-internal.aliyuncs.com/uploads/a.png');
  });

  it('objectKey 原样拼接（保持与历史输出一致，不剥离前导斜杠）', () => {
    expect(
      buildOssPublicUrl({ ...base, customDomain: 'cdn.example.com' }, '/a.png'),
    ).toBe('https://cdn.example.com//a.png');
  });
});

describe('isCustomDomainUrl', () => {
  it('hostname 精确匹配才算命中', () => {
    expect(
      isCustomDomainUrl('https://cdn.example.com/a.png', 'cdn.example.com'),
    ).toBe(true);
    expect(
      isCustomDomainUrl(
        'https://cdn.example.com/a.png',
        'https://cdn.example.com/',
      ),
    ).toBe(true);
  });

  it('拒绝后缀伪装的主机名', () => {
    expect(
      isCustomDomainUrl(
        'https://cdn.example.com.evil.com/a.png',
        'cdn.example.com',
      ),
    ).toBe(false);
  });

  it('未配置自定义域名时一律不命中', () => {
    expect(isCustomDomainUrl('https://cdn.example.com/a.png', '')).toBe(false);
  });

  it('自定义域名带路径前缀时，路径也必须命中该前缀', () => {
    expect(
      isCustomDomainUrl(
        'https://cdn.example.com/oss/a.png',
        'https://cdn.example.com/oss',
      ),
    ).toBe(true);
    expect(
      isCustomDomainUrl(
        'https://cdn.example.com/other/a.png',
        'https://cdn.example.com/oss',
      ),
    ).toBe(false);
  });
});

describe('isCloudAssetUrl', () => {
  it('识别各类云存储地址', () => {
    expect(isCloudAssetUrl('https://b.oss-cn-beijing.aliyuncs.com/a.png')).toBe(
      true,
    );
    expect(isCloudAssetUrl('https://b.s3.us-east-1.amazonaws.com/a.png')).toBe(
      true,
    );
    expect(
      isCloudAssetUrl('https://b.cos.ap-guangzhou.myqcloud.com/a.png'),
    ).toBe(true);
  });

  it('识别内部协议与本地路径', () => {
    expect(isCloudAssetUrl('asset://abc')).toBe(true);
    expect(isCloudAssetUrl('/api/workspace/p1/a.png')).toBe(true);
    expect(
      isCloudAssetUrl('http://localhost:3000/uploads/ai-assets/1/a.png'),
    ).toBe(true);
  });

  it('自定义域名命中（绑定 CNAME 后不再含 aliyuncs.com）', () => {
    expect(
      isCloudAssetUrl('https://cdn.example.com/uploads/ai-assets/1/a.png', {
        ossCustomDomain: 'cdn.example.com',
      }),
    ).toBe(true);
  });

  it('未配置自定义域名时该地址不算云端', () => {
    expect(isCloudAssetUrl('https://cdn.example.com/data/1/a.png')).toBe(false);
  });

  it('外部临时地址仍视为未同步', () => {
    expect(isCloudAssetUrl('https://vendor.example.com/out/clip.mp4')).toBe(
      false,
    );
    expect(isCloudAssetUrl('')).toBe(false);
  });
});
