/** An apt repository's signing key as this package ships it, so an image build fetches no key. */
export interface AptSigningKey {
  /** The primary key's full fingerprint, checked against `keyring` by this package's tests. */
  readonly fingerprint: string;
  /** Base64 of the binary keyring apt's `signed-by` reads. */
  readonly keyring: string;
}

// Each keyring is `gpg --export-options export-minimal --export <fingerprint>` of the key the project
// publishes at the URL above it.

/** https://repo.mysql.com/RPM-GPG-KEY-mysql-2025 (expires 2027-10-23) */
export const MYSQL_APT_KEY: AptSigningKey = {
  fingerprint: "BCA43417C3B485DD128EC6D4B7B3B788A8D3785C",
  keyring:
    "mQINBGU2rNoBEACSi5t0nL6/Hj3d0PwsbdnbY+SqLUIZ3uWZQm6tsNhvTnahvPPZBGdl99iWYTt2KmXp0KeN2s9pmLKkGAbacQP1" +
    "RqzMFnoHawSMf0qTUVjAvhnI4+qzMDjTNSBq9fa3nHmOYxownnrRkpiQUM/yD7/JmVENgwWb6akZeGYrXch9jd4XV3t8OD6TGzTe" +
    "dTki0TDNr6YZYhC7jUm9fK9Zs299pzOXSxRRNGd+3H9gbXizrBu4L/3lUrNf//rM7OvV9Ho7u9YYyAQ3L3+OABK9FKHNhrpi8Q0c" +
    "bhvWkD4oCKJ+YZ54XrOG0YTg/YUAs5/3//FATI1sWdtLjJ5pSb0onV3LIbarRTN8lC4Le/5kd3lcot9J8b3EMXL5p9OGW7wBfmNV" +
    "RSUI74Vmwt+v9gyp0Hd0keRCUn8lo/1V0YD9i92KsE+/IqoYTjnya/5kX41jB8vr1ebkHFuJ404+G6ETd0owwxq64jLIcsp/GBZH" +
    "GU0RKKAo9DRLH7rpQ7PVlnw8TDNlOtWt5EJlBXFcPL+NgWbqkADAyA/XSNeWlqonvPlYfmasnAHApMd9NhPQhC7hJTjCiAwG8UyW" +
    "pV8Dj07DHFQ5xBbkTnKH2OrJtguPqSNYtTASbsWz09S8ujoTDXFT17NbFM2dMIiq0a4VQB3SzH13H2io9Cbg/TzJrJGmwgoXgwAR" +
    "AQABtDZNeVNRTCBSZWxlYXNlIEVuZ2luZWVyaW5nIDxteXNxbC1idWlsZEBvc3Mub3JhY2xlLmNvbT6JAlQEEwEIAD4CGwMFCwkI" +
    "BwIGFQoJCAsCBBYCAwECHgECF4AWIQS8pDQXw7SF3RKOxtS3s7eIqNN4XAUCaPoZowUJB4XTyQAKCRC3s7eIqNN4XAIED/9F8cSg" +
    "F+VHilpXe8gSTbVn5sNRnAsIYgMonsGqsrzUOv+3Gy4+e4guhRLe3m1PpQJqyIQ/upbGptP48YsIY8ix2pyzYr1dB8W1TcNUYcQv" +
    "Tdb8/Exd1nDpLzdwoil7b5W2r3jpsor/b1cou7vju/ObBbkU5xai4waCMqO9llp3ePQTJBa1RwV01taryGZJa2xRKe7k1lwdWINA" +
    "LICIQ0aSfy3Q24lWlj0CRiDxAE7UdbtBaqyr5omqUnOXR5kZdnOfjyAbsofMuQNSLTUg1hoSunp9llv/ayeaCu54qkmkqG8U5gKU" +
    "DNnYhLTIto7uf2A86Ufr2/P1hiJ6MzvHKEI+xtvalKDm5M+/kwSXTnT4e2ERJ0eBnfxwfJlThcYCWOsyM1jyRaFqXYKxF+r/bfvX" +
    "ga/C+n7VbDEV9VdXfTEjDiSjoeLzaNkNNaDqrp5k4VSkekeGluOhYdXOiBI2oSDAP2dvIcpQYuQIrU3TW2YHRLhrN57IaTeFYCA7" +
    "ij6k8GdQYL15Hub9SavhMQ1qwLTLRp0QeKTvw2y1cZ9yJD3rih3NZq0Ul3rZel7TfDG+TX6n57mBk2z0zmNGuqLirQr6TUUM0Fvl" +
    "26Zael5w4n5wRKsUdj3/GjchMGWLlu52s+0MKuB9nNowTIejuhT57x7H67Ho88eIZaWmFC9psvCHJLkCDQRlNqzaARAAsdvBo8WR" +
    "qZ5WVVk6lReD8b6Zx83eJUkV254YX9zn5t8KDRjYOySwS75mJIaZLsv0YQjJk+5rt10tejyCrJIFo9CMvCmjUKtVbgmhfS5+fUDR" +
    "rYCEZBBSa0Dvn68EBLiHugr+SPXF6o1hXEUqdMCpB6oVp6X45JVQroCKIH5vsCtw2jU8S2/IjjV0V+E/zitGCiZaoZ1f6NG7ozyF" +
    "ep1CSAReZu/sssk0pCLlfCebRd9Rz3QjSrQhWYuJa+eJmiF4oahnpUGktxMD632I9aG+IMfjtNJNtX32MbO+Se+cCtVc3cxSa/pR" +
    "+89a3cb9IBA5tFF2Qoekhqo/1mmLi93Xn6uDUhl5tVxTnB217dBT27tw+p0hjd9hXZRQbrIZUTyh3+8EMfmAjNSIeR+th86xRd9X" +
    "FRr9EOqrydnALOUr9cT7TfXWGEkFvn6ljQX7f4RvjJOTbc4jJgVFyu8K+VU6u1NnFJgDiNGsWvnYxAf7gDDbUSXEuC2anhWvxPvp" +
    "LGmsspngge4yl+3nv+UqZ9sm6LCebR/7UZ67tYz3p6xzAOVgYsYcxoIUuEZXjHQtsYfTZZhrjUWBJ09jrMvlKUHLnS437SLbgoXV" +
    "YZmcqwAWpVNOLZf+fFm4IE5aGBG5Dho2CZ6ujngW9Zkn98T1d4N0MEwwXa2V6T1ijzcqD7GApZUAEQEAAYkCPAQYAQgAJgIbDBYh" +
    "BLykNBfDtIXdEo7G1Lezt4io03hcBQJo+hmtBQkHhdPTAAoJELezt4io03hcOTAP/2JsMj7a1xIeWN35+lvnsVE1t68hhipLUO0/" +
    "Cj7pV8QsBUlIrs9u6cQ2Qzz5VGTHTd6YhrX5xsPP8TUh50DWBx74IeFf8o5WxKlZ3eH0WnO0O96qNKW5BpQRsWNjF1kBWx6lnSyd" +
    "uMZRUTV4+2EeEciwXiBDPl5kHqW/Q7bGoV0YokwF1CC2igdCmHM+MY97Fpt8cbzakl8kp2U4Z+fJ9oX467FF355pnEAxO0msZqjg" +
    "yxolP/EcgIiqufzuRSYXk8teRsaC7elR+Bpi51CBgyl9EIEpoX/PfIBN3buEbb5zwMNL0PGw6b44oams6P5cMpbzGWikFGnDJyik" +
    "VXlJuvaQdAQv7xMBvYU7HcLiYcM4Pt9uVGNEU321QIovFLhx/vH57Df+Fxx8FfHFP3MjVPzmldGHL67tUvquCTSxB/8fwEfA4b5a" +
    "bZwNy3E10DYhL4w5PjzXl4/kbnVpZwtuyS5qMNg9n6cEWiSo15ldzV5iHTyprXx3RhO6krpJUFAcbCEwr2LmI2XYZguvGCSFm3LC" +
    "uf4g7GDJ1u3RAtivCNCQ4sVgTLPoCNGW90Unf44s3vzmWDREXgkzSZthslxJHPE5y3Kh0qM1jQSuN+VNVHLGriOaOlYRtZoGGStO" +
    "NYhlBCoJudMv77etKsN/mPdhJotVLMUpzeespcu5G2qqc5zt",
};

/** https://supplychain.mariadb.com/mariadb-keyring-2019.gpg */
export const MARIADB_APT_KEY: AptSigningKey = {
  fingerprint: "177F4010FE56CA3336300305F1656F24C74CD1D8",
  keyring:
    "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",
};

/** https://www.postgresql.org/media/keys/ACCC4CF8.asc */
export const PGDG_APT_KEY: AptSigningKey = {
  fingerprint: "B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8",
  keyring:
    "mQINBE6XR8IBEACVdDKT2HEH1IyHzXkb4nIWAY7echjRxo7MTcj4vbXAyBKOfjjaUrBEJWHN6fjKJXOYWXHLIYg0hOGeW9qcSiaa" +
    "1/rYIbOzjfGfhE4x0Y+NJHS1db0VG6GUj3qXaeyqIJGS2z7m0Thy4Lgr/LpZlZ78Nf1fliSzBlMo1sV7PpP/7zUO+aA4bKa8Rio3" +
    "weMXQOZgclzgeSdqtwKnyKTQdXY5MkH1QXyFIk1nTfWwyqpJjHlgtwMic2cxjqG5nnV9rIYlTTjYG6RBglq0SmzF/raBnF4Lwjxq" +
    "4qRqvRllBXdFu5+2pMfCIZ10HPRdqDCTN60DUix+BTzBUT30NzaLhZbOMT5RvQtvTVgWpeIn20i2NrPWNCUhhj490dKDLpK/v+A5" +
    "/i8zPvN4c6MkDHi1FZfaoz3863dylUBR3Ip26oM0hHXf4/2UA/oA4pCl2W0hc4aNtozjKHkVjRx5Q8/hVYu+39csFWxo6YSB/KgI" +
    "Ew+0W8DiTII3RQj/OlD68ZDmGLyQPiJvaEtY9fDrcSpI0Esm0i4sjkNbuuh0Cvwwwqo5EF1zfkVjTqz2REYQGMJGc5LUbIpk5sMH" +
    "o1HWV038TWxlDRwtOdzw08zQA6BeWe9FOokRPeR2AqhyaJJwOZJodKZ76S+LDwFkTLzEKnYPCzkoRwLrEdNt1M7wQBThnC5z6wAR" +
    "AQABtBxQb3N0Z3JlU1FMIERlYmlhbiBSZXBvc2l0b3J5iQJOBBMBCAA4AhsDBQsJCAcDBRUKCQgLBRYCAwEAAh4BAheAFiEEuXsK" +
    "/KoaR/BE8kSgf8x9RqzMTPgFAlhtCD8ACgkQf8x9RqzMTPgECxAAk8uL+dwveTv6eH21tIHcltt8U3Ofajdo+D/ayO53LiYOxi27" +
    "kdHD0zvFMUWXLGxQtWyeqqDRvDagfWglHucIcaLxoxNwL8+e+9hVFIEskQAYkVToBCKMXTQDLarz8/J030Pmcv3ihbwB+jhnykMu" +
    "yyNmht4kq0CNgnlcMCdVz0d3z/09puryIHJrD+A8y3TD4RM74snQuwc9u5bsckvRtRJKbP3GX5JaFZAqUyZNRJRJTn2OQRBhCpxh" +
    "lZ2afkAPFIq2aVnEt/Ie6tmeRCzsW3lOxEH2K7MQSfSu/kRz7ELfCz3NJHj7rMzC+76Rhsas60t9CjmvMuGONEpctijDWONLCuch" +
    "3Pdj6XpC+MVxpgBy2VUdkunb48YhXNW0jgFGM/BFRj+dMQOUbY8PjJjsmVV0joDruWATQG/M4C7O8iU0B7o6yVv4m8LDEN9CiR6r" +
    "7H17m4xZseT3f+0QpMe7iQjz6XxTUFRQxXqzmNnloA1T7VjwPqIIzkj/u0V8nICG/ktLzp1OsCFatWXh7LbU+hwYl6gsFH/mFDqV" +
    "xJ3+DKQivyf1NatzEwl62foVjGUSpvh3ymtmtUQ4JUkNDsXiRBWczaiGSuzD9Qi0ONdkAX3bewqmN4TfE+XIpCPxxHXwGq9Rv1IF" +
    "jOdCX0iG436GHyTLC1tTUIKF5xV4Y0+cXIM=",
};
